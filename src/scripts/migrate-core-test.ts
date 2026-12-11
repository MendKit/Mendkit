/**
 * Migrate, the core additions: Wi-Fi, printers, Outlook, mapped drives, desktop, fonts, certificates, game
 * saves, accounts and path rewriting, the old drive's registry (read-only, always unloaded), the top-up,
 * several files in flight, older MendKit peers, direct cables and the pre-move report. Run by npm test.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { planAccounts, rewriteArrived, rewritePaths, rootsForPlan } from '../engine/accounts';
import { expandGamePath, gameItems, gameRoots, loadGames } from '../engine/gamesaves';
import { addressesForDisplay, Channel, FEATURES, isLinkLocal, MigrateEvent, runSource, startDestination } from '../engine/migrate';
import { moreRoots, oldMoreItems } from '../engine/moveitems';
import { bitlockerAdvice, bitlockerFromLsblk, copyHive, hiveLoadScript, OldProfile, onOldDrive, readOldHive } from '../engine/olddrive';
import { bundleFromOldWindows, certFacts, certFromStoreBlob, outlookAccountsFromDump, progIdApp } from '../engine/oldsettings';
import { lockedByProgram, markOpenPst, outlookAccounts, OutlookInfo, outlookPlan } from '../engine/outlook';
import { applyTicks, beforeAfter, buildReport, estimateSeconds, fileResults, fmtDuration, matchResults, premoveHtml, reportText, tickedKeys, totals, withEstimate } from '../engine/premove';
import { cupsAddPrinterCommand, cupsName, hostOf, printbrmRestoreCommand, printerPlans, printersFromCups, printersFromWindows } from '../engine/printers';
import { dumpHive, dumpText, Hive, REG_BINARY, REG_DWORD, REG_SZ } from '../engine/regf';
import { safetyProblems } from '../engine/safety';
import { applyPlan, bundleForDrive, emptyBundle, HereNow, readBundle, smbToUnc, uncToSmb, undoCommand, UndoRecord, windowsDriveCommand } from '../engine/sysmove';
import { MoveRecord, topUpWords } from '../engine/topup';
import { CommandDef } from '../engine/types';
import { keysMayTravel, needsKey, nmcliAddArgs, nmFieldsTerse, parseNmcliShow, parseNmKeyfile, parseWindowsProfile, stripKeys, validKey, WifiProfile, windowsProfileXml, macSecurity } from '../engine/wifi';
import { dockAppsFromPlist, linuxDesktop } from '../main/moveprobe';
import { TEST_CERT_B64 } from './test-cert';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`migrate core: ${msg}`);
};
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TEST_CERT = Buffer.from(TEST_CERT_B64, 'base64');

// ---------- a tiny registry hive writer, only for these tests (the reader is src/engine/regf.ts) ----------
export interface HNode { name: string; utf16?: boolean; values?: { name: string; type: number; data: Buffer }[]; children?: HNode[]; listKind?: 'lh' | 'ri' }
export function buildHive(root: HNode): Buffer {
  const buf = Buffer.alloc(4 * 1024 * 1024);
  let at = 4096 + 32; // after the base block and the hbin header
  const cell = (size: number): number => {
    const len = (size + 4 + 7) & ~7;
    const off = at - 4096;
    buf.writeInt32LE(-len, at);
    at += len;
    return off;
  };
  const data = (off: number) => 4096 + off + 4;
  const writeKey = (n: HNode): number => {
    const nameBuf = n.utf16 ? Buffer.from(n.name, 'utf16le') : Buffer.from(n.name, 'latin1');
    const nk = cell(76 + nameBuf.length);
    const p = data(nk);
    buf.write('nk', p, 'ascii');
    buf.writeUInt16LE(n.utf16 ? 0 : 0x20, p + 2);
    buf.writeUInt16LE(nameBuf.length, p + 72);
    nameBuf.copy(buf, p + 76);
    const vals = n.values ?? [];
    if (vals.length) {
      const offs = vals.map((v) => {
        const vn = Buffer.from(v.name, 'latin1');
        const vk = cell(20 + vn.length);
        const q = data(vk);
        buf.write('vk', q, 'ascii');
        buf.writeUInt16LE(vn.length, q + 2);
        buf.writeUInt32LE(v.type, q + 12);
        buf.writeUInt16LE(1, q + 16);
        vn.copy(buf, q + 20);
        if (v.data.length <= 4) {
          buf.writeUInt32LE((v.data.length | 0x80000000) >>> 0, q + 4);
          v.data.copy(buf, q + 8);
        } else if (v.data.length > 16344) {
          buf.writeUInt32LE(v.data.length, q + 4);
          const segs: number[] = [];
          for (let i = 0; i < v.data.length; i += 16344) {
            const part = v.data.subarray(i, i + 16344);
            const s = cell(part.length);
            part.copy(buf, data(s));
            segs.push(s);
          }
          const list = cell(segs.length * 4);
          segs.forEach((s, i) => buf.writeUInt32LE(s, data(list) + i * 4));
          const db = cell(8);
          buf.write('db', data(db), 'ascii');
          buf.writeUInt16LE(segs.length, data(db) + 2);
          buf.writeUInt32LE(list, data(db) + 4);
          buf.writeUInt32LE(db, q + 8);
        } else {
          buf.writeUInt32LE(v.data.length, q + 4);
          const d = cell(v.data.length);
          v.data.copy(buf, data(d));
          buf.writeUInt32LE(d, q + 8);
        }
        return vk;
      });
      const vl = cell(offs.length * 4);
      offs.forEach((o, i) => buf.writeUInt32LE(o, data(vl) + i * 4));
      buf.writeUInt32LE(vals.length, p + 36);
      buf.writeUInt32LE(vl, p + 40);
    } else buf.writeUInt32LE(0xffffffff, p + 40);
    const kids = (n.children ?? []).map(writeKey);
    if (kids.length) {
      let list: number;
      if (n.listKind === 'ri') {
        const half = Math.ceil(kids.length / 2);
        const li = [kids.slice(0, half), kids.slice(half)].filter((x) => x.length).map((part) => {
          const c = cell(4 + part.length * 4);
          buf.write('li', data(c), 'ascii');
          buf.writeUInt16LE(part.length, data(c) + 2);
          part.forEach((k, i) => buf.writeUInt32LE(k, data(c) + 4 + i * 4));
          return c;
        });
        list = cell(4 + li.length * 4);
        buf.write('ri', data(list), 'ascii');
        buf.writeUInt16LE(li.length, data(list) + 2);
        li.forEach((k, i) => buf.writeUInt32LE(k, data(list) + 4 + i * 4));
      } else {
        list = cell(4 + kids.length * 8);
        buf.write('lh', data(list), 'ascii');
        buf.writeUInt16LE(kids.length, data(list) + 2);
        kids.forEach((k, i) => buf.writeUInt32LE(k, data(list) + 4 + i * 8));
      }
      buf.writeUInt32LE(kids.length, p + 20);
      buf.writeUInt32LE(list, p + 28);
    } else buf.writeUInt32LE(0xffffffff, p + 28);
    return nk;
  };
  const rootOff = writeKey(root);
  const binSize = Math.ceil((at - 4096) / 4096) * 4096;
  buf.write('regf', 0, 'ascii');
  buf.writeUInt32LE(rootOff, 0x24);
  buf.writeUInt32LE(binSize, 0x28);
  buf.write('hbin', 4096, 'ascii');
  buf.writeUInt32LE(binSize, 4096 + 8);
  return buf.subarray(0, 4096 + binSize);
}
export const sz = (s: string) => Buffer.from(`${s}\0`, 'utf16le');
export const dw = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

export async function migrateCoreTests(root: string): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-movecore-'));
  try {
    testWifi();
    testPrinters();
    testOutlook();
    testAccounts();
    await testRewriteArrived(tmp);
    testReport();
    testSettingsPlan();
    testGames(root, tmp);
    testLinks();
    await testHives(tmp);
    await testParallel(tmp);
    await testDropMidFile(tmp);
    await testTopUp(tmp);
    await testOlderPeers(tmp);
    await testSettingsOverLink(tmp);
    testWiring(root);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function testWifi(): void {
  // Odd characters: emoji, "&", "<", quotes and accents survive by hex SSID; the key is escaped in the XML.
  const odd: WifiProfile = { ssid: 'Café & <Bar> "5G" 🙂', name: 'Café & <Bar> "5G" 🙂', hidden: false, kind: 'wpa2-psk', autoConnect: true, key: 'p<a>s&s"w\'d 1' };
  const xml = windowsProfileXml(odd)!;
  must(xml && /<hex>[0-9A-F]+<\/hex>/.test(xml) && !xml.includes('<Bar>'), 'odd characters are not escaped in the Windows profile');
  const back = parseWindowsProfile(xml.replace('<protected>false</protected>', '<protected>false</protected>'))!;
  must(back.ssid === odd.ssid && back.key === odd.key && back.kind === 'wpa2-psk' && !back.hidden, `odd network did not round-trip: ${JSON.stringify(back)}`);
  // A hidden network keeps its flag; an open one has no key; a protected key (no key=clear) is not taken.
  const hidden = parseWindowsProfile(windowsProfileXml({ ...odd, ssid: 'Hidden', name: 'Hidden', hidden: true })!)!;
  must(hidden.hidden && hidden.ssid === 'Hidden', 'hidden network lost its flag');
  const open = parseWindowsProfile(windowsProfileXml({ ssid: 'Library', name: 'Library', hidden: false, kind: 'open', autoConnect: false, key: null })!)!;
  must(open.kind === 'open' && open.key === null && !open.autoConnect && !needsKey(open), 'open network read wrongly');
  const prot = parseWindowsProfile(xml.replace('<protected>false</protected>', '<protected>true</protected>'))!;
  must(prot.key === null, 'an encrypted (protected) key was taken as a password');
  // Enterprise (802.1X): no shared password can move; it keeps its own profile from Windows, without any key.
  const ent = parseWindowsProfile('<?xml version="1.0"?><WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1"><name>Corp</name><SSIDConfig><SSID><name>Corp</name></SSID></SSIDConfig><MSM><security><authEncryption><authentication>WPA2</authentication><encryption>AES</encryption><useOneX>true</useOneX></authEncryption><sharedKey><keyType>passPhrase</keyType><protected>false</protected><keyMaterial>leak</keyMaterial></sharedKey><OneX><EAPConfig><EapHostConfig><EapMethod><Type xmlns="x">25</Type></EapMethod></EapHostConfig></EAPConfig></OneX></security></MSM></WLANProfile>')!;
  must(ent.kind === 'enterprise' && ent.key === null && ent.eap === 'PEAP' && !/leak/.test(ent.winXml ?? ''), `enterprise network read wrongly: ${JSON.stringify(ent)}`);
  must(nmcliAddArgs(ent) === null && macSecurity(ent) === null, 'an enterprise network would be added with a password');
  must(validKey({ kind: 'wpa2-psk' }, '12345678') && !validKey({ kind: 'wpa2-psk' }, '1234567') && validKey({ kind: 'wpa2-psk' }, 'a'.repeat(63)) && !validKey({ kind: 'wpa2-psk' }, 'z'.repeat(64)) && validKey({ kind: 'wpa2-psk' }, 'ab'.repeat(32)), 'WPA key lengths judged wrongly');
  must(windowsProfileXml({ ...odd, key: null }) === null && windowsProfileXml({ ...odd, key: 'short' }) === null, 'a network without a usable key would be added');
  const args = nmcliAddArgs({ ...odd, hidden: true })!;
  must(args.includes('802-11-wireless.hidden') && args[args.indexOf('wifi-sec.psk') + 1] === odd.key && args[args.indexOf('ssid') + 1] === odd.ssid, 'nmcli arguments wrong (one argument each, no shell)');
  must(nmFieldsTerse('Cafe\\: 2.4:uuid-1:802-11-wireless').join('|') === 'Cafe: 2.4|uuid-1|802-11-wireless', 'nmcli terse escapes not read');
  const nm = parseNmcliShow('802-11-wireless.ssid:Cafe\\: 2.4\n802-11-wireless.hidden:yes\nconnection.autoconnect:no\n802-11-wireless-security.key-mgmt:sae\n802-11-wireless-security.psk:secret123\n', 'Cafe');
  must(nm && nm.ssid === 'Cafe: 2.4' && nm.hidden && !nm.autoConnect && nm.kind === 'wpa3-sae' && nm.key === 'secret123', `nmcli show read wrongly: ${JSON.stringify(nm)}`);
  const kf = parseNmKeyfile('[connection]\nid=Home\ntype=wifi\n[wifi]\nssid=72;111;109;101;\nhidden=true\n[wifi-security]\nkey-mgmt=wpa-psk\npsk=homepass1\n');
  must(kf && kf.ssid === 'Home' && kf.hidden && kf.key === 'homepass1', 'NetworkManager keyfile with a byte-list SSID read wrongly');
  must(parseNmKeyfile('[connection]\ntype=ethernet\n') === null, 'a wired connection was read as Wi-Fi');
  // Keys: only over the live link, or on a drive when the person ticked it.
  must(keysMayTravel('network') && !keysMayTravel('drive') && !keysMayTravel('drive', false) && keysMayTravel('drive', true), 'Wi-Fi password travel rule wrong');
  must(stripKeys([odd]).every((w) => w.key === null) && odd.key, 'stripKeys changed the original or kept a key');
  const b = { ...emptyBundle('win32', 'old', 'ann', 'C:\\Users\\ann'), wifi: [odd], wifiKeys: true };
  const drive = bundleForDrive(b, false);
  must(!JSON.stringify(drive).includes(odd.key!) && !drive.wifiKeys, 'a drive backup holds a Wi-Fi password without the tick');
  must(JSON.stringify(bundleForDrive(b, true)).includes('p<a>s&s'), 'the ticked drive backup lost the password');
  console.log('migrate core: Wi-Fi odd names, open, hidden and enterprise networks, keys only over the link or when ticked OK');
}

function testPrinters(): void {
  const list = printersFromWindows({
    printers: [
      { Name: 'Microsoft Print to PDF', DriverName: 'Microsoft Print To PDF', PortName: 'PORTPROMPT:' },
      { Name: 'Office HP', DriverName: 'HP Universal Printing PCL 6', PortName: 'IP_192.168.1.50' },
      { Name: 'Brother', DriverName: 'Brother HL-L2350DW series', PortName: '192.168.1.51_1' },
      { Name: 'Epson USB', DriverName: 'EPSON ET-2720 Series', PortName: 'USB001' },
      { Name: 'Canon WSD', DriverName: 'Canon Generic', PortName: 'WSD-1234' },
      { Name: '\\\\server\\Front Desk', DriverName: 'Xerox', PortName: 'nul:', Type: 'Connection' },
      { Name: 'Tagged', DriverName: 'Lexmark Universal v2', PortName: 'LexPort' },
    ],
    ports: [{ Name: 'LexPort', PrinterHostAddress: '10.0.0.9', PortNumber: 9100 }],
    default: 'Office HP',
  });
  const by = (n: string) => list.find((p) => p.name === n)!;
  must(by('Microsoft Print to PDF').connection === 'virtual' && by('Office HP').host === '192.168.1.50' && by('Office HP').isDefault, 'Windows printers read wrongly');
  must(by('Brother').host === '192.168.1.51' && by('Epson USB').connection === 'usb' && by('Canon WSD').connection === 'network' && by('\\\\server\\Front Desk').connection === 'shared' && by('Tagged').host === '10.0.0.9', `ports read wrongly: ${JSON.stringify(list)}`);
  // A printer whose driver is missing on the new Windows computer is listed with what to install, not half-added.
  const plans = printerPlans(list, 'win32', { have: ['Brother'], drivers: ['HP Universal Printing PCL 6'] });
  const pl = (n: string) => plans.find((p) => p.printer.name === n)!;
  must(pl('Office HP').how === 'windows-port' && pl('Tagged').verdict === 'manual' && /Lexmark Universal v2/.test(pl('Tagged').detail) && /Add device/.test(pl('Tagged').after ?? ''), 'missing driver not reported as something to install');
  must(pl('Brother').verdict === 'skip' && pl('Epson USB').verdict === 'manual' && pl('Microsoft Print to PDF').verdict === 'skip' && pl('\\\\server\\Front Desk').how === 'windows-shared', 'printer plans wrong');
  must(printerPlans(list, 'win32', { have: [], printbrm: true }).filter((p) => p.how === 'printbrm').length === 5, 'PrintBrm does not carry the real printers');
  const cups = printerPlans(list, 'linux', { have: [] });
  must(cups.find((p) => p.printer.name === 'Office HP')!.how === 'cups-driverless', 'network printer not driverless on Linux');
  must(cupsName('HP LaserJet #2/Office') === 'HP_LaserJet_2_Office' && cupsName('\\\\srv\\Front Desk') === 'Front_Desk', `CUPS names: ${cupsName('HP LaserJet #2/Office')}`);
  must(hostOf('ipp://printer.local:631/ipp/print') === 'printer.local' && hostOf('socket://10.0.0.5:9100') === '10.0.0.5', 'printer URI hosts');
  const fromCups = printersFromCups('device for Office_HP: ipp://192.168.1.50/ipp/print\ndevice for USB_Epson: usb://EPSON/ET-2720\ndevice for PDF: cups-pdf:/\n', 'system default destination: Office_HP\n', { Office_HP: "printer-make-and-model='HP LaserJet Pro' printer-location='Front office'" });
  must(fromCups.length === 3 && fromCups[0].isDefault && fromCups[0].driver === 'HP LaserJet Pro' && fromCups[0].location === 'Front office' && fromCups[1].connection === 'usb' && fromCups[2].connection === 'virtual', `CUPS listing read wrongly: ${JSON.stringify(fromCups)}`);
  must(cupsAddPrinterCommand({ name: 'x', driver: '', connection: 'network', uri: "ipp://h/p' ; rm", isDefault: false }, 0) === null, 'a printer address with quotes was put in a command');
  const c = cupsAddPrinterCommand(fromCups[0], 0)!;
  must(c.literalArgs && /-m everywhere/.test(c.args[1]) && /lpstat -p 'Office_HP'/.test(c.args[1]), 'driverless CUPS command wrong');
  must(!/-O\s*FORCE/i.test(printbrmRestoreCommand('C:\\x\\p.printerExport').args.join(' ')), 'PrintBrm restore would replace existing printers');
  console.log('migrate core: printers (Windows ports, shared, USB, WSD, CUPS), a missing driver listed with what to install, PrintBrm never forces OK');
}

function testOutlook(): void {
  const acc = outlookAccounts([
    { 'Account Name': 'ann@example.com', Email: 'ann@example.com', 'IMAP Server': 'imap.example.com', 'IMAP Password': 'SECRET' },
    { 'Account Name': 'ann@example.com', Email: 'ann@example.com', 'IMAP Server': 'imap.example.com' },
    { 'Account Name': 'Old POP', Email: 'old@isp.net', 'POP3 Server': 'pop.isp.net', 'POP3 Password2': 'SECRET2' },
    { 'Account Name': 'work@contoso.com', Email: 'work@contoso.com', 'Service UID': 'abc' },
    { 'Account Name': 'Outlook Data File' },
  ]);
  must(acc.length === 3 && acc[0].kind === 'IMAP' && acc[1].kind === 'POP' && acc[2].kind === 'Exchange or Microsoft 365' && !JSON.stringify(acc).includes('SECRET'), `Outlook accounts: ${JSON.stringify(acc)}`);
  must(lockedByProgram({ code: 'EBUSY' }) && !lockedByProgram({ code: 'ENOENT' }), 'locked file not recognised');
  return void (async () => undefined)();
}

async function testOutlookOpenPst(): Promise<void> {
  const files = await markOpenPst([{ path: 'a.pst', bytes: 5 }, { path: 'b.pst', bytes: 7 }], async (p) => {
    if (p === 'a.pst') throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  must(files[0].open && !files[1].open, 'a .pst open in Outlook was not noticed');
  const o: OutlookInfo = { classic: true, newOutlook: false, running: true, accounts: outlookAccounts([{ Email: 'old@isp.net', 'POP3 Server': 'pop.isp.net' }]), pst: files, ost: [{ path: 'x.ost', bytes: 9 }], signatures: 3, templates: 1, autocomplete: 1 };
  const win = outlookPlan(o, 'win32', { classic: true, newOutlook: false });
  const line = (id: string) => win.find((l) => l.id === id)!;
  must(/Close Outlook/.test(line('outlook-pst').before ?? '') && /open in Outlook/.test(line('outlook-pst').detail), 'an open .pst does not ask to close Outlook first');
  must(line('outlook-ost').verdict === 'skip' && line('outlook-rules').verdict === 'manual' && /Export Rules/.test(line('outlook-rules').before ?? '') && line('outlook-autocomplete').verdict === 'manual', 'Outlook plan wrong for a POP account');
  const newOnly = outlookPlan(o, 'win32', { classic: false, newOutlook: true });
  must(/new Outlook keeps its signatures with the account/.test(newOnly.find((l) => l.id === 'outlook-signatures')!.detail) && /read-only/.test(newOnly.find((l) => l.id === 'outlook-pst')!.after ?? ''), 'new Outlook differences not said');
  must(/Import/.test(outlookPlan(o, 'darwin', { classic: false, newOutlook: false }).find((l) => l.id === 'outlook-pst')!.after ?? ''), 'Mac PST import step missing');
  const m365 = outlookPlan({ ...o, accounts: [{ name: 'w', email: 'w@contoso.com', kind: 'Exchange or Microsoft 365' }], pst: [] }, 'win32', { classic: true, newOutlook: false });
  must(m365.find((l) => l.id === 'outlook-autocomplete')!.verdict === 'skip' && m365.find((l) => l.id === 'outlook-rules')!.verdict === 'skip', 'server-side autocomplete and rules treated as local');
  console.log('migrate core: Outlook (.pst open in Outlook, .ost left, accounts without passwords, rules, classic and new Outlook) OK');
}

function testAccounts(): void {
  const to = { name: 'Family', home: 'C:\\Users\\Family', platform: 'win32' as const };
  const plans = planAccounts([
    { from: { name: 'Mom', home: 'E:\\Users\\Mom', platform: 'win32' }, to },
    { from: { name: 'Dad', home: 'E:\\Users\\Dad', platform: 'win32' }, to },
    { from: { name: 'Kid', home: 'E:\\Users\\Kid', platform: 'win32' }, to: { name: 'Kid', home: 'C:\\Users\\Kid', platform: 'win32' } },
  ]);
  must(plans[0].subfolder === 'From Mom' && plans[0].settings && plans[1].subfolder === 'From Dad' && !plans[1].settings && /left out/.test(plans[1].note ?? ''), `two accounts into one: ${JSON.stringify(plans)}`);
  must(plans[2].subfolder === null && plans[2].settings, 'one account into its own was given a subfolder');
  const items = [{ id: 'documents', label: 'Documents', root: 'C:\\Users\\Family\\Documents' }, { id: 'firefox', label: 'Firefox', root: 'C:\\Users\\Family\\AppData\\Roaming\\Mozilla\\Firefox' }];
  const r1 = rootsForPlan(items, plans[0]);
  const r2 = rootsForPlan(items, plans[1]);
  must(r1.documents.endsWith('From Mom') && !!r1.firefox && r2.documents.endsWith('From Dad') && !r2.firefox, 'roots for merged accounts wrong');
  // Path rewriting: whole folder names only, every form settings files use.
  const win = 'path=C:\\Users\\Ann\\Documents;x="C:\\\\Users\\\\Ann\\\\Music";u=file:///C:/Users/Ann/Pictures;l=c:\\users\\ann\\x;n=C:\\Users\\Anne\\x;o=C:\\Users\\Ann.old\\x;d=C:\\Users\\Ann-2\\x;e=C:\\Users\\Ann';
  const w = rewritePaths(win, 'C:\\Users\\Ann', 'C:\\Users\\Anna', 'win32');
  must(w.count === 5 && w.text.includes('C:\\Users\\Anna\\Documents') && w.text.includes('C:\\\\Users\\\\Anna\\\\Music') && w.text.includes('file:///C:/Users/Anna/Pictures') && w.text.includes('C:\\Users\\Anne\\x') && w.text.includes('Ann.old') && w.text.includes('Ann-2') && w.text.endsWith('e=C:\\Users\\Anna'), `Windows path rewrite: ${w.count} ${w.text}`);
  const sp = rewritePaths('"file:///C:/Users/John%20Smith/x"', 'C:\\Users\\John Smith', 'C:\\Users\\john', 'win32');
  must(sp.count === 1 && sp.text.includes('file:///C:/Users/john/x'), `URL-escaped name not rewritten: ${sp.text}`);
  const px = rewritePaths('a=/home/ann/x b=/home/anna/x c=/backup/home/ann/x d="/home/ann" e=/home/Ann/x', '/home/ann', '/home/bob', 'linux');
  must(px.count === 2 && px.text.includes('a=/home/bob/x') && px.text.includes('/home/anna/x') && px.text.includes('/backup/home/ann/x') && px.text.includes('"/home/bob"') && px.text.includes('/home/Ann/x'), `Linux path rewrite: ${px.text}`);
  must(rewritePaths('x', '/home/a', '/home/a', 'linux').count === 0, 'rewrote to the same folder');
  console.log('migrate core: accounts (two into one get their own folders, settings from one), path rewriting with look-alike names OK');
}

async function testRewriteArrived(tmp: string): Promise<void> {
  const d = path.join(tmp, 'rw');
  fs.mkdirSync(d);
  const prefs = path.join(d, 'prefs.js');
  const other = path.join(d, 'notes.txt');
  const bin = path.join(d, 'settings.json');
  fs.writeFileSync(prefs, 'user_pref("browser.download.dir", "/home/ann/Downloads");\n');
  fs.writeFileSync(other, '/home/ann/Downloads');
  fs.writeFileSync(bin, Buffer.from([0x2f, 0x68, 0x00, 0x6d]));
  const done = await rewriteArrived([prefs, other, bin], { home: '/home/ann', platform: 'linux' }, { home: '/home/bob', platform: 'linux' });
  must(done.length === 1 && fs.readFileSync(prefs, 'utf8').includes('/home/bob/Downloads') && fs.readFileSync(other, 'utf8') === '/home/ann/Downloads' && !fs.existsSync(`${prefs}.mendkit-part`), 'arrived settings rewritten wrongly');
  must((await rewriteArrived([prefs], { home: 'C:\\Users\\ann', platform: 'win32' }, { home: '/home/bob', platform: 'linux' })).length === 0, 'a Windows path was rewritten on Linux');
}

function testReport(): void {
  const r = {
    computer: 'OLD-PC',
    system: 'win32' as const,
    made: new Date().toISOString(),
    sections: [
      { id: 'files', title: 'Files', items: [
        { id: 'documents', name: 'Documents', verdict: 'move' as const, selected: true, detail: '10 files.', bytes: 1e9, files: 1000, technical: 'C:\\Users\\Ann\\Documents' },
        { id: 'videos', name: 'Videos', verdict: 'move' as const, selected: true, detail: '2 files.', bytes: 4e9, files: 2 },
      ] },
      { id: 'left', title: 'Left', items: [{ id: 'passwords', name: 'Saved passwords <script>', verdict: 'manual' as const, selected: false, detail: 'Locked.', before: 'Turn on sync.', after: 'Sign in.' }, { id: 'p2', name: 'Again', verdict: 'manual' as const, selected: false, detail: 'x', before: 'Turn on sync.' }] },
    ],
  };
  must(estimateSeconds(100e6, 0, 10e6) === 10 && estimateSeconds(0, 1000, 1e6, 4) === 1 && fmtDuration(30) === 'under a minute' && fmtDuration(7800) === 'about 2 hours 10 minutes', 'estimate maths');
  const est = withEstimate(r, { bytesPerSecond: 100e6, measured: true, link: 'cable' });
  must(est.estimate!.bytes === 5e9 && est.estimate!.seconds === 54 && /measured/.test(est.estimate!.speed), `estimate: ${JSON.stringify(est.estimate)}`);
  const ticked = applyTicks(r, ['files/videos', 'left/passwords']);
  must(totals(ticked).bytes === 1e9 && tickedKeys(ticked).join() === 'files/documents' && ticked.sections[1].items[0].verdict === 'manual', 'ticks: unticking a manual item must not matter, unticking videos must');
  const ba = beforeAfter(r);
  must(ba.before.length === 1 && ba.after.length === 1, 'before and after lists repeat');
  const res = matchResults(ticked, fileResults('files', [{ id: 'documents', label: 'Documents', files: 1000 }], [{ file: 'Documents/a.txt', reason: 'The file is open in another program' }]));
  must(res[0].outcome === 'partly' && /999 of 1,000/.test(res[0].detail) && res[1].outcome === 'left-out' && res[2].outcome === 'manual', `results matched back wrongly: ${JSON.stringify(res)}`);
  const all = fileResults('files', [{ id: 'videos', label: 'Videos', files: 2 }], [{ file: 'videos/a', reason: 'The drive is full' }, { file: 'videos/b', reason: 'The drive is full' }]);
  must(all[0].outcome === 'failed', 'an item whose files all failed was not failed');
  const simple = premoveHtml(r, { mode: 'simple', version: '9', shop: { name: 'Hadlock & Co', phone: '1', email: '' } });
  const tech = premoveHtml(r, { mode: 'technician', version: '9' });
  must(!simple.includes('C:\\Users\\Ann') && tech.includes('C:\\Users\\Ann') && simple.includes('Hadlock &amp; Co') && !simple.includes('<script>'), 'customer copy: simple mode shows paths or text is not escaped');
  must(reportText(r, 'technician').includes('C:\\Users\\Ann') && !reportText(r, 'simple').includes('C:\\Users\\Ann'), 'technician text missing paths');
  console.log('migrate core: pre-move report (estimate, ticks, before and after, results matched back, customer copy escaped, simple and technician) OK');
}

const here = (platform: 'win32' | 'darwin' | 'linux', extra: Partial<HereNow> = {}): HereNow => ({ platform, wifi: ['Already'], printers: [], printerDrivers: ['HP Universal Printing PCL 6'], letters: ['C', 'Z'], bookmarks: [], desktopIds: ['firefox.desktop', 'org.gnome.Nautilus.desktop'], macApps: ['/Applications/Safari.app'], linuxDesktop: 'gnome', fonts: [], certs: [], wifiDevice: 'en0', ...extra });

function testSettingsPlan(): void {
  const b = emptyBundle('win32', 'OLD', 'ann', 'C:\\Users\\ann');
  b.wifiKeys = true;
  b.wifi = [{ ssid: 'Home', name: 'Home', hidden: false, kind: 'wpa2-psk', autoConnect: true, key: 'homepass1' }, { ssid: 'Already', name: 'Already', hidden: false, kind: 'open', autoConnect: true }, { ssid: 'Corp', name: 'Corp', hidden: false, kind: 'enterprise', autoConnect: true, eap: 'PEAP' }];
  b.printers = [{ name: 'Office HP', driver: 'HP Universal Printing PCL 6', connection: 'network', host: '192.168.1.50', uri: 'socket://192.168.1.50:9100', isDefault: true }, { name: 'Odd %USERNAME% printer', driver: 'Unknown', connection: 'network', host: '10.0.0.1', isDefault: false }];
  b.drives = [{ letter: 'Z', path: '\\\\nas\\share' }, { letter: 'Y', path: '\\\\nas\\My Files' }];
  b.desktop = { wallpaper: { file: 'wallpaper/w.jpg', name: 'w.jpg' }, pins: ['Firefox', 'Word'], defaults: [{ what: 'Web browser', mime: 'x-scheme-handler/http', app: 'Firefox', id: 'firefox.desktop' }] };
  b.fonts = [{ name: 'Lato (TrueType)', file: 'Lato.ttf' }];
  b.certs = [{ subject: 'Ann', issuer: 'CA', thumb: 'A'.repeat(40), expires: '2099-01-01T00:00:00Z', hasKey: true, exportable: true, file: 'certs/a.pfx', withKey: true }, { subject: 'Old', issuer: 'CA', thumb: 'B'.repeat(40), expires: '2001-01-01T00:00:00Z', hasKey: false, exportable: false, file: 'certs/b.cer' }];
  for (const t of ['win32', 'darwin', 'linux'] as const) {
    const plan = applyPlan(b, here(t), { settingsDir: '/tmp/s', fontsDir: t === 'win32' ? 'C:\\F' : undefined, dockBackup: '/tmp/d.plist' });
    for (const e of plan) {
      if (e.command) {
        must(e.command.literalArgs || e.command.safety?.level === 'routine', `${t} ${e.id}: values from the old computer must be run as written (literalArgs)`);
        must(!safetyProblems(e.command as CommandDef).length, `${t} ${e.id}: ${safetyProblems(e.command as CommandDef).join('; ')}`);
        // A Wi-Fi password is never in a command line on Windows or Linux (a file, deleted at once, or nmcli in-process).
        if (t !== 'darwin') must(!e.command.args.join(' ').includes('homepass1'), `${t}: a Wi-Fi password is in a command line`);
      }
      if (e.verdict === 'move' && (e.command || e.action) && e.command?.safety?.level !== 'routine') must(e.safety && e.safety.level === 'change' && e.safety.undo, `${t} ${e.id} changes settings without a safety block`);
    }
    const w = (id: string) => plan.find((e) => e.id === id)!;
    must(w('wifi:1').verdict === 'skip' && w('wifi:2').verdict === 'manual' && w('wifi:0').verdict === 'move', `${t}: Wi-Fi plan wrong`);
    must(w('cert:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB').verdict === 'skip', 'an expired certificate would be added');
    if (t === 'win32') {
      must(w('wifi:0').action?.kind === 'wifi-windows' && w('drive:0').verdict === 'manual' && w('drive:1').verdict === 'move' && w('printer:1').verdict === 'manual' && /Unknown/.test(w('printer:1').detail) && w('defaults').verdict === 'manual' && w('defaults').page === 'ms-settings:defaultapps' && w('pins').page === 'ms-settings:taskbar', 'Windows apply plan wrong');
      must(w('printer:0').command!.args[3].includes("'Office HP'") && w('fonts').undos!.length === 1, 'Windows printer or font plan wrong');
    }
    if (t === 'linux') must(w('wifi:0').action?.kind === 'wifi-nmcli' && w('drive:0').action?.kind === 'bookmark' && w('default:x-scheme-handler/http').verdict === 'move', 'Linux apply plan wrong');
    if (t === 'darwin') must(w('wifi:0').command?.exec === 'networksetup' && w('wifi:0').command?.admin && w('cert:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA').verdict === 'manual', 'Mac apply plan wrong');
  }
  // The %USERNAME% in a printer name reaches PowerShell as written (literalArgs) and quoted.
  const odd = applyPlan({ ...b, printers: [{ ...b.printers[1], driver: 'HP Universal Printing PCL 6' }] }, here('win32'), { settingsDir: '/s' }).find((e) => e.section === 'printers' && e.command)!;
  must(odd.command!.literalArgs && odd.command!.args[3].includes("'Odd %USERNAME% printer'"), 'a printer name with %NAME% is not passed as written');
  must(windowsDriveCommand({ letter: 'Z', path: "\\\\nas\\it's" }).args[3].includes("it''s") && !/UserName|Password/i.test(windowsDriveCommand({ letter: 'Z', path: '\\\\n\\s' }).args[3]), 'mapped drive stores a user name or is not quoted');
  must(uncToSmb('\\\\nas\\My Files\\x') === 'smb://nas/My%20Files/x' && smbToUnc('smb://nas/My%20Files/x') === '\\\\nas\\My Files\\x', 'UNC and smb:// conversion');
  // Mac: only Dock apps installed here are put in the Dock.
  const mac = { ...emptyBundle('darwin', 'M', 'a', '/Users/a'), desktop: { pins: [], defaults: [], dockApps: ['file:///Applications/Safari.app/', 'file:///Applications/Missing.app/'] } };
  const dock = applyPlan(mac, here('darwin'), { settingsDir: '/s', dockBackup: '/tmp/d.plist' }).find((e) => e.id === 'dock')!;
  must(dock && dock.command!.args[1].includes('Safari.app') && !dock.command!.args[1].includes('Missing.app') && /defaults export com.apple.dock/.test(dock.command!.args[1]), 'Dock plan wrong');
  must(dockAppsFromPlist('<key>persistent-apps</key><array><dict><key>_CFURLString</key><string>file:///Applications/Safari.app/</string></dict></array><key>persistent-others</key><array><dict><key>_CFURLString</key><string>file:///Users/a/Downloads/</string></dict></array>').join() === 'file:///Applications/Safari.app/', 'Dock apps read wrongly');
  // Undo: every record builds a command from its own fields, and refuses bad ones.
  const recs: UndoRecord[] = [{ kind: 'wifi', platform: 'win32', name: 'Home' }, { kind: 'wifi', platform: 'darwin', name: 'Home', device: 'en0' }, { kind: 'wifi', platform: 'linux', name: 'Home' }, { kind: 'printer', platform: 'win32', name: 'Office HP' }, { kind: 'printer', platform: 'linux', name: 'Office_HP' }, { kind: 'drive', letter: 'Y' }, { kind: 'wallpaper', platform: 'win32', previous: 'C:\\w.jpg' }, { kind: 'dock', backup: '/tmp/d.plist' }, { kind: 'favorites', schema: 'org.gnome.shell', previous: "['a.desktop']" }, { kind: 'default-app', mime: 'text/html', previous: 'firefox.desktop' }, { kind: 'font', valueName: 'Lato (TrueType)' }, { kind: 'cert', platform: 'win32', thumb: 'A'.repeat(40) }];
  for (const r of recs) {
    const c = undoCommand(r)!;
    must(c && c.literalArgs && !safetyProblems(c).length, `undo for ${r.kind} wrong`);
  }
  must(undoCommand({ kind: 'drive', letter: 'ZZ' }) === null && undoCommand({ kind: 'wifi', platform: 'darwin', name: 'x', device: 'en0; rm' }) === null && undoCommand({ kind: 'cert', platform: 'win32', thumb: 'x' }) === null, 'a bad undo record was accepted');
  let threw = false;
  try {
    readBundle({ mendkit: 'nope' });
  } catch {
    threw = true;
  }
  must(threw, 'something that is not a settings bundle was accepted');
  must(progIdApp('ChromeHTML') === 'Google Chrome' && progIdApp('FirefoxURL-308046B0AF4A39CB') === 'Firefox', 'default app names');
  must(linuxDesktop({ XDG_CURRENT_DESKTOP: 'X-Cinnamon' }) === 'cinnamon' && linuxDesktop({ XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }) === 'gnome', 'Linux desktop detection');
  console.log('migrate core: settings apply plan on all three systems (safety blocks, literal arguments, no password in a command line, nothing replaced, undo from records) OK');
}

function testGames(root: string, tmp: string): void {
  const games = loadGames(path.join(root, 'definitions'));
  const ids = games.map((g) => g.id);
  must(ids.length > 30 && new Set(ids).size === ids.length, 'game list has duplicates');
  const raw = fs.readFileSync(path.join(root, 'definitions', 'gamesaves.json'), 'utf8');
  must(/Ludusavi/.test(raw) && /non-commercial/.test(raw), 'the game list must say why it is MendKit\'s own');
  must(expandGamePath('{LocalLow}/Team Cherry/Hollow Knight', 'win32', { home: 'C:\\Users\\a' }) === 'C:\\Users\\a\\AppData\\LocalLow\\Team Cherry\\Hollow Knight', 'LocalLow path');
  must(expandGamePath('{MacSupport}/x', 'linux', { home: '/home/a' }) === null, 'a Mac folder was used on Linux');
  const home = path.join(tmp, 'gh');
  fs.mkdirSync(path.join(home, '.minecraft', 'saves'), { recursive: true });
  const items = gameItems(games, 'linux', { home }, (p) => fs.existsSync(p));
  must(items.length === 1 && items[0].id === 'game-minecraft-java', `game items: ${JSON.stringify(items)}`);
  const roots = gameRoots(games, 'darwin', { home: '/Users/a' }, 'win32');
  must(roots['game-minecraft-java'] && !roots['game-steam'], 'a save that only works on Windows was accepted on a Mac');
  const r = moreRoots({ platform: 'darwin', home: '/Users/a' }, games, '/s');
  must(r['outlook-pst'] === '/Users/a/Documents/Outlook Files' && r['mk-settings'] === '/s' && r.fonts === '/Users/a/Library/Fonts', 'receiving roots wrong');
  console.log('migrate core: game saves (MendKit\'s own list, no duplicates, saves only to systems that can use them) OK');
}

function testLinks(): void {
  must(isLinkLocal('169.254.10.2') && isLinkLocal('fe80::1%eth0') && isLinkLocal('::ffff:169.254.1.1') && !isLinkLocal('192.168.1.2') && !isLinkLocal('fd00::1'), 'link-local addresses');
  const list = addressesForDisplay({
    eth0: [{ address: '192.168.1.5', family: 'IPv4', internal: false, netmask: '255.255.255.0', mac: '', cidr: null }],
    eth1: [{ address: '169.254.7.7', family: 'IPv4', internal: false, netmask: '255.255.0.0', mac: '', cidr: null }],
    tb0: [{ address: 'fe80::abcd', family: 'IPv6', internal: false, netmask: 'ffff:ffff:ffff:ffff::', mac: '', cidr: null, scopeid: 3 }],
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '255.0.0.0', mac: '', cidr: null }],
  } as NodeJS.Dict<os.NetworkInterfaceInfo[]>);
  must(list[0].direct && list.some((a) => a.address === 'fe80::abcd%tb0' && a.direct) && list[list.length - 1].address === '192.168.1.5' && !list.some((a) => a.address.startsWith('127.')), `direct cable addresses: ${JSON.stringify(list)}`);
  must(bitlockerFromLsblk('{"blockdevices":[{"name":"sdb","fstype":null,"children":[{"name":"sdb1","fstype":"vfat"},{"name":"sdb3","fstype":"BitLocker","size":"200G","label":""}]}]}').map((d) => d.device).join() === '/dev/sdb3', 'BitLocker partitions not found in lsblk');
  must(/recovery key/.test(bitlockerAdvice('win32')) && /cryptsetup bitlkOpen/.test(bitlockerAdvice('linux')) && /macOS cannot open/.test(bitlockerAdvice('darwin')), 'BitLocker advice');
}

async function testHives(tmp: string): Promise<void> {
  const big = Buffer.alloc(20000, 7);
  const tree: HNode = { name: 'ROOT', children: [
    { name: 'Network', children: [{ name: 'Z', values: [{ name: 'RemotePath', type: REG_SZ, data: sz('\\\\nas\\share') }, { name: 'UserName', type: REG_SZ, data: sz('ann') }] }] },
    { name: 'Control Panel', children: [{ name: 'Desktop', values: [{ name: 'WallPaper', type: REG_SZ, data: sz('C:\\Users\\Ann\\Pictures\\beach.jpg') }] }] },
    { name: 'Software', listKind: 'ri', children: [
      { name: 'Big', values: [{ name: 'Blob', type: REG_BINARY, data: big }, { name: 'Small', type: REG_DWORD, data: dw(42) }] },
      { name: 'Ünïcode Kéy', utf16: true, values: [{ name: 'v', type: REG_SZ, data: sz('ok') }] },
      { name: 'Microsoft', children: [{ name: 'Office', children: [{ name: '16.0', children: [{ name: 'Outlook', children: [{ name: 'Profiles', children: [{ name: 'Outlook', children: [{ name: '9375CFF0413111d3B88A00104B2A6676', children: [{ name: '00000002', values: [{ name: 'Account Name', type: REG_BINARY, data: Buffer.from('ann@isp.net\0', 'utf16le') }, { name: 'POP3 Server', type: REG_BINARY, data: Buffer.from('pop.isp.net\0', 'utf16le') }, { name: 'POP3 Password2', type: REG_BINARY, data: Buffer.from('SECRET') }] }] }] }] }] }] }] }] },
    ] },
  ] };
  const hive = buildHive(tree);
  const h = Hive.fromBuffer(hive);
  const d = dumpHive(h, ['Network', 'Software', 'Control Panel\\Desktop'], 8);
  must(dumpText(d, 'Network\\Z', 'RemotePath') === '\\\\nas\\share' && dumpText(d, 'software\\big', 'small') === '42', `hive values: ${JSON.stringify(Object.keys(d.keys))}`);
  must(Buffer.from(String(d.keys['Software\\Big'].values.Blob.data), 'base64').equals(big), 'large (split) registry value read wrongly');
  must(dumpText(d, 'Software\\Ünïcode Kéy', 'v') === 'ok', 'UTF-16 key name read wrongly');
  must(outlookAccountsFromDump(d).length === 1 && outlookAccountsFromDump(d)[0].kind === 'POP' && !JSON.stringify(outlookAccountsFromDump(d)).includes('SECRET'), 'Outlook accounts from an old hive');
  let bad = false;
  try {
    Hive.fromBuffer(Buffer.from('not a hive'));
  } catch {
    bad = true;
  }
  must(bad, 'a file that is not a hive was read');
  // An old drive: the hive is copied, never opened for writing, and always let go of.
  const drive = path.join(tmp, 'olddrive');
  const user = path.join(drive, 'Users', 'Ann');
  fs.mkdirSync(path.join(user, 'AppData', 'Roaming', 'Microsoft', 'SystemCertificates', 'My', 'Certificates'), { recursive: true });
  fs.mkdirSync(path.join(user, 'Pictures'), { recursive: true });
  fs.mkdirSync(path.join(drive, 'Windows', 'System32', 'config'), { recursive: true });
  const nt = path.join(user, 'NTUSER.DAT');
  fs.writeFileSync(nt, hive);
  fs.writeFileSync(`${nt}.LOG1`, 'log');
  fs.writeFileSync(path.join(user, 'Pictures', 'beach.jpg'), 'jpeg');
  const before = { hash: sha(fs.readFileSync(nt)), mtime: fs.statSync(nt).mtimeMs, files: fs.readdirSync(user).sort().join() };
  const work = path.join(tmp, 'work');
  fs.mkdirSync(work);
  const copy = copyHive(nt, path.join(work, 'c'));
  must(fs.existsSync(path.join(work, 'c', 'NTUSER.DAT.LOG1')) && sha(fs.readFileSync(copy)) === before.hash, 'hive copy without its logs');
  const own = await readOldHive(nt, ['Network'], { workDir: work, useReg: false });
  must(own.dump && own.unloaded && dumpText(own.dump, 'Network\\Z', 'RemotePath'), 'read-only hive reader failed');
  // Windows' reg load path, with stand-ins: a good run, a hive that fails to unload, and a run that crashes.
  const scripts: string[] = [];
  const ok = await readOldHive(nt, ['Network'], { workDir: work, useReg: true, runner: { run: async (s) => (scripts.push(s), `MK_DUMP ${JSON.stringify(own.dump)}\nMK_UNLOADED`) } });
  must(ok.unloaded && ok.dump && !ok.problem, 'a loaded hive that was unloaded was reported wrongly');
  must(/finally/.test(scripts[0]) && /reg\.exe unload/.test(scripts[0]) && /HKU\\\$name/.test(scripts[0]) && !scripts[0].includes(nt), 'the load script does not always unload, or loads the old drive\'s own file');
  const stuck = await readOldHive(nt, ['Network'], { workDir: work, useReg: true, runner: { run: async () => `MK_DUMP ${JSON.stringify(own.dump)}\nMK_UNLOAD_FAILED` } });
  must(!stuck.unloaded && /next time it starts/.test(stuck.problem ?? '') && stuck.dump, 'a hive that fails to unload is not reported for the next start');
  const crash = await readOldHive(nt, ['Network'], { workDir: work, useReg: true, runner: { run: async () => { throw new Error('PowerShell stopped'); } } });
  must(crash.dump && dumpText(crash.dump, 'Network\\Z', 'RemotePath'), 'a crashed reg load did not fall back to the read-only reader');
  must(fs.readdirSync(work).filter((f) => f.startsWith('mk-hive-')).length === 0, 'temporary hive copies were left behind');
  let threw = false;
  try {
    hiveLoadScript('x', 'HKLM\\SOFTWARE', []);
  } catch {
    threw = true;
  }
  must(threw, 'a hive name that is not MendKit\'s own was accepted');
  // The settings read from that old drive.
  const blob = Buffer.alloc(12 + TEST_CERT.length);
  blob.writeUInt32LE(32, 0);
  blob.writeUInt32LE(1, 4);
  blob.writeUInt32LE(TEST_CERT.length, 8);
  TEST_CERT.copy(blob, 12);
  const facts = certFacts(certFromStoreBlob(Buffer.concat([Buffer.from([3, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 9, 9]), blob]))!)!;
  must(facts && facts.subject === 'MendKit Test Person' && facts.thumb === '758C118E9E02F77104BE78B0CAE4FD3CCDED187C', `certificate from the old store: ${JSON.stringify(facts)}`);
  fs.writeFileSync(path.join(user, 'AppData', 'Roaming', 'Microsoft', 'SystemCertificates', 'My', 'Certificates', facts.thumb), blob);
  const wl = path.join(drive, 'ProgramData', 'Microsoft', 'Wlansvc', 'Profiles', 'Interfaces', '{guid}');
  fs.mkdirSync(wl, { recursive: true });
  fs.writeFileSync(path.join(wl, '1.xml'), windowsProfileXml({ ssid: 'OldHome', name: 'OldHome', hidden: true, kind: 'wpa2-psk', autoConnect: true, key: 'whatever1' })!.replace('<protected>false</protected>', '<protected>true</protected>'));
  const p: OldProfile = { name: 'Ann', home: user, platform: 'win32', systemRoot: drive };
  must(onOldDrive(p, 'C:\\Users\\Ann\\Pictures\\beach.jpg') === path.join(user, 'Pictures', 'beach.jpg') && onOldDrive(p, 'C:\\..\\x') === null, 'old paths not mapped onto the drive');
  const settings = path.join(tmp, 'arrived');
  const b = bundleFromOldWindows(p, own.dump ? dumpHive(Hive.open(nt), ['Network', 'Control Panel\\Desktop', 'Software\\Microsoft\\Office\\16.0\\Outlook\\Profiles'], 8) : null, null, settings);
  must(b.wifi.length === 1 && b.wifi[0].key === null && b.wifi[0].hidden && !b.wifiKeys, 'Wi-Fi from an old drive should be names only');
  must(b.drives.length === 1 && b.drives[0].path === '\\\\nas\\share' && !JSON.stringify(b.drives).includes('ann"'), 'mapped drive from the old hive (path only)');
  must(b.desktop.wallpaper && fs.existsSync(path.join(settings, b.desktop.wallpaper.file)), 'wallpaper not copied from the old drive');
  must(b.certs.length === 1 && !b.certs[0].withKey && fs.existsSync(path.join(settings, b.certs[0].file!)), 'public certificate from the old drive');
  must(b.outlook?.accounts[0]?.email === 'ann@isp.net', 'Outlook account from the old hive');
  must(sha(fs.readFileSync(nt)) === before.hash && fs.statSync(nt).mtimeMs === before.mtime && fs.readdirSync(user).sort().join() === before.files, 'the old drive was changed');
  must(oldMoreItems(p, []).every((i) => i.root.startsWith(drive)), 'old drive items point outside the drive');
  console.log('migrate core: old drive registry (read-only copy, reg load always unloaded, a hive that will not unload reported, damaged hives refused), Wi-Fi names, drives, wallpaper, Outlook and certificates from it OK');
}

function makeTree(dir: string, n: number, size = 1000): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < n; i++) {
    const rel = `f${i % 7}/file ${i}.bin`;
    const data = crypto.randomBytes(size + (i % 13) * 100);
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), data);
    out[rel] = sha(data);
  }
  return out;
}
const same = (dir: string, want: Record<string, string>) => Object.entries(want).every(([rel, h]) => fs.existsSync(path.join(dir, rel)) && sha(fs.readFileSync(path.join(dir, rel))) === h);
const parts = (dir: string): string[] => {
  const out: string[] = [];
  const walkDir = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walkDir(path.join(d, e.name));
      else if (e.name.endsWith('.mendkit-part')) out.push(e.name);
    }
  };
  if (fs.existsSync(dir)) walkDir(dir);
  return out;
};

async function testParallel(tmp: string): Promise<void> {
  const src = path.join(tmp, 'par-src');
  const dst = path.join(tmp, 'par-dst');
  const want = makeTree(src, 120);
  let speed = 0;
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
  const m = await runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: (e: MigrateEvent) => e.phase === 'progress' && e.bytesPerSecond && (speed = e.bytesPerSecond) }).done;
  must(m.copied === 120 && !m.failed.length && (m.parallel ?? 1) > 1 && same(dst, want), `parallel transfer: copied ${m.copied}, lanes ${m.parallel}, failed ${JSON.stringify(m.failed.slice(0, 2))}`);
  void speed;
  // Two files whose names this computer sees as one (a.txt and A.TXT from Linux, on Windows or a Mac) never share a place.
  const s2 = path.join(tmp, 'par-case');
  fs.mkdirSync(s2);
  for (const n of ['note.txt', 'NOTE.txt', 'Note.TXT']) fs.writeFileSync(path.join(s2, n), n);
  const d2 = path.join(tmp, 'par-case-dst');
  const m2 = await runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: s2 }], apps: null, probeBytes: 0, onEvent: () => undefined }).done.catch((e) => e);
  void d2;
  must(!(m2 instanceof Error) && m2.copied === 3, 'case-only name clash broke a parallel transfer');
  const names = fs.readdirSync(dst).filter((n) => /^note/i.test(n));
  const got = names.map((n) => fs.readFileSync(path.join(dst, n), 'utf8')).sort().join();
  must(got === ['NOTE.txt', 'Note.TXT', 'note.txt'].sort().join(), `files in flight shared a name: ${got}`);
  // On Linux the three are different names and keep them; where letter case is ignored two get "(migrated)".
  if (process.platform === 'linux') must(names.sort().join() === ['NOTE.txt', 'Note.TXT', 'note.txt'].sort().join(), `Linux names changed: ${names.join()}`);
  // With the probe: a measured speed comes back.
  const big = path.join(tmp, 'par-big');
  fs.mkdirSync(big);
  fs.writeFileSync(path.join(big, 'big.bin'), crypto.randomBytes(9 * 1024 * 1024));
  let measured = 0;
  const m3 = await runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: big }], apps: null, probeBytes: 2 * 1024 * 1024, onEvent: (e) => e.phase === 'speed' && (measured = e.bytesPerSecond) }).done;
  must(measured > 0 && (m3.speed ?? 0) > 0, 'the speed was not measured');
  // The first connection finishes its small files early and keeps the link alive while another sends a large one.
  const mix = path.join(tmp, 'par-mix');
  fs.mkdirSync(mix);
  const mixWant: Record<string, string> = {};
  // The first connection asks first and gets the small file at the top; the large one, in a subfolder, goes to the other.
  const bigData = crypto.randomBytes(24 * 1024 * 1024);
  fs.mkdirSync(path.join(mix, 'sub'));
  fs.writeFileSync(path.join(mix, 'sub', 'big.bin'), bigData);
  mixWant['sub/big.bin'] = sha(bigData);
  fs.writeFileSync(path.join(mix, 'small.txt'), 'small');
  mixWant['small.txt'] = sha('small');
  const mixDst = path.join(tmp, 'par-mix-dst');
  const dest2 = await startDestination({ name: 'new', roots: { documents: mixDst }, onEvent: () => undefined, port: 0, beacon: false });
  const m4 = await runSource({ host: '127.0.0.1', port: dest2.port, code: dest2.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: mix }], apps: null, probeBytes: 0, workers: 2, keepAliveMs: 5, onEvent: () => undefined }).done;
  dest2.stop();
  must(m4.copied === 2 && same(mixDst, mixWant), 'a keep-alive from an idle connection broke the transfer');
  dest.stop();
  console.log(`migrate core: ${m.parallel} files in flight over encrypted links, every file checked by SHA-256, names that clash kept apart, speed measured OK`);
}

/** A relay between the two computers that cuts one connection after some bytes, like Wi-Fi dropping. */
function cuttingRelay(targetPort: number, cutConnection: number, afterBytes: number): Promise<{ port: number; close: () => void; cut: () => boolean }> {
  let n = 0;
  let didCut = false;
  const socks = new Set<net.Socket>();
  const server = net.createServer((a) => {
    const mine = ++n;
    const b = net.connect(targetPort, '127.0.0.1');
    socks.add(a);
    socks.add(b);
    let moved = 0;
    a.on('data', (d) => {
      moved += d.length;
      if (mine === cutConnection && moved > afterBytes && !didCut) {
        didCut = true;
        a.destroy();
        b.destroy();
        return;
      }
      b.write(d);
    });
    b.on('data', (d) => a.write(d));
    a.on('close', () => b.destroy());
    b.on('close', () => a.destroy());
    a.on('error', () => undefined);
    b.on('error', () => undefined);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, close: () => (server.close(), socks.forEach((s) => s.destroy())), cut: () => didCut })));
}

async function testDropMidFile(tmp: string): Promise<void> {
  const src = path.join(tmp, 'drop-src');
  const dst = path.join(tmp, 'drop-dst');
  fs.mkdirSync(src);
  const want: Record<string, string> = {};
  for (let i = 0; i < 12; i++) {
    const data = crypto.randomBytes(3 * 1024 * 1024);
    fs.writeFileSync(path.join(src, `video ${i}.mp4`), data);
    want[`video ${i}.mp4`] = sha(data);
  }
  const errors: string[] = [];
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: (e) => e.phase === 'error' && errors.push(e.message), port: 0, beacon: false });
  // The third connection (an extra lane) is cut part-way through a file.
  const relay = await cuttingRelay(dest.port, 3, 4 * 1024 * 1024);
  const first = await runSource({ host: '127.0.0.1', port: relay.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined }).done.then(() => null, (e: Error) => e);
  relay.close();
  must(relay.cut() && first instanceof Error, 'the dropped connection did not end the transfer');
  await sleep(300);
  must(parts(dst).length === 0, `unfinished pieces left behind: ${parts(dst).join()}`);
  for (const f of fs.existsSync(dst) ? fs.readdirSync(dst) : []) must(sha(fs.readFileSync(path.join(dst, f))) === want[f], `a broken file was kept: ${f}`);
  const arrivedBefore = fs.existsSync(dst) ? fs.readdirSync(dst).length : 0;
  // Running it again picks up where it stopped: what arrived is skipped (checked by SHA-256), the rest arrives.
  const again = await runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined }).done;
  must(again.skipped === arrivedBefore && again.copied === 12 - arrivedBefore && same(dst, want) && fs.readdirSync(dst).length === 12, `resume after a drop: skipped ${again.skipped}, copied ${again.copied}, had ${arrivedBefore}`);
  dest.stop();
  console.log(`migrate core: a connection dropped mid-file ends the transfer cleanly (no pieces, no broken files); running again resumes (${arrivedBefore} already there) OK`);
}

async function testTopUp(tmp: string): Promise<void> {
  const src = path.join(tmp, 'tu-src');
  const dst = path.join(tmp, 'tu-dst');
  const recDir = path.join(tmp, 'tu-rec');
  fs.mkdirSync(src);
  const put = (n: string, t: string, mtime?: number) => {
    fs.writeFileSync(path.join(src, n), t);
    if (mtime) fs.utimesSync(path.join(src, n), new Date(mtime), new Date(mtime));
  };
  const t0 = Date.now() - 86400000;
  put('untouched.txt', 'same', t0);
  put('changed-there.txt', 'v1', t0);
  put('changed-both.txt', 'v1', t0);
  put('deleted-here.txt', 'keep me deleted', t0);
  let record = new MoveRecord(recDir, 'peer-1', 'old');
  let topUp = false;
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false, topUpFor: () => (topUp ? record : null), onArrived: (_p, f) => record.add(f) });
  const send = () => runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, info: { machine: 'peer-1' }, onEvent: () => undefined }).done;
  const main = await send();
  record.flush();
  must(main.copied === 4 && record.size === 4, `main move ${main.copied}, record ${record.size}`);
  // After the main move: the customer works on the new computer, and the old one is used a little longer.
  fs.writeFileSync(path.join(dst, 'changed-both.txt'), 'edited on the new computer');
  fs.rmSync(path.join(dst, 'deleted-here.txt'));
  put('changed-there.txt', 'v2 from the old computer');
  put('changed-both.txt', 'v2 from the old computer');
  put('new.txt', 'brand new');
  record = new MoveRecord(recDir, 'peer-1', 'old'); // read back from disk, as after a restart
  topUp = true;
  let destSummary: any = null;
  const dest2 = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: (e) => e.phase === 'done' && (destSummary = e.summary), port: 0, beacon: false, topUpFor: () => record, onArrived: (_p, f) => record.add(f) });
  const second = await runSource({ host: '127.0.0.1', port: dest2.port, code: dest2.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, info: { machine: 'peer-1' }, onEvent: () => undefined }).done;
  await sleep(100);
  const r = (n: string) => fs.readFileSync(path.join(dst, n), 'utf8');
  must(r('changed-there.txt') === 'v2 from the old computer', 'a file untouched here was not brought up to date');
  must(r('changed-both.txt') === 'edited on the new computer' && r('changed-both (migrated).txt') === 'v2 from the old computer', 'a file the customer changed here was replaced');
  must(!fs.existsSync(path.join(dst, 'deleted-here.txt')), 'a top-up brought back a file the customer deleted');
  must(r('new.txt') === 'brand new' && r('untouched.txt') === 'same', 'new or untouched files wrong');
  const t = destSummary.topUp;
  must(t && t.added.length === 1 && t.updated.length === 1 && t.keptBoth.length === 1 && t.unchanged === 2 && second.copied === 3, `top-up summary: ${JSON.stringify(t)}`);
  must(/1 new file copied/.test(topUpWords(t)) && /beside it/.test(topUpWords(t)), 'top-up words');
  dest.stop();
  dest2.stop();
  console.log('migrate core: top up (new, updated when untouched here, kept both when changed here, deletions here respected, record read back) OK');
}

/**
 * MendKit 0.20 on the other side, played by hand with the 0.20 protocol (its pairing, one connection, features
 * ['hash'], no settings, no session). A newer MendKit never falls back to it on its own; when the technician says
 * the other computer is older, it speaks exactly that, with the 0.20 items only.
 */
async function testOlderPeers(tmp: string): Promise<void> {
  // An old receiving computer.
  const got: string[] = [];
  let sawSettings = false;
  let connections = 0;
  let paired = 0;
  const server = net.createServer(async (sock) => {
    connections++;
    const ch = new Channel(sock);
    try {
      await ch.legacyHandshake('destination', '123456');
      paired++;
      await ch.recvJson('hello');
      await ch.sendJson({ t: 'welcome', name: 'old-dest', roots: ['documents'], features: ['hash'] });
      const m = await ch.recvJson('manifest');
      sawSettings = m.settings === true || !!m.items.find((i: any) => i.id !== 'documents');
      await ch.sendJson({ t: 'ready' });
      for (;;) {
        const msg = await ch.recvJson();
        if (msg.t === 'done') break;
        if (msg.t !== 'file') throw new Error(`0.20 does not know ${msg.t}`);
        got.push(msg.rel);
        await ch.sendJson({ t: 'file-reply', action: 'send' });
        for (;;) {
          const f = await ch.recv();
          if (f.type === 2) continue;
          break;
        }
        await ch.sendJson({ t: 'file-ack', ok: true, error: null, already: false });
      }
      await ch.sendJson({ t: 'done-ack' });
    } catch {
      /* ends below */
    } finally {
      ch.close();
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const src = path.join(tmp, 'old-peer-src');
  const fonts = path.join(tmp, 'old-peer-fonts');
  fs.mkdirSync(src);
  fs.mkdirSync(fonts);
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(src, `${i}.txt`), String(i));
  fs.writeFileSync(path.join(fonts, 'a.ttf'), 'font');
  const events: string[] = [];
  const oldPort = (server.address() as net.AddressInfo).port;
  const toOld = (legacyPeer: boolean) => runSource({ host: '127.0.0.1', port: oldPort, code: '123456', name: 'new-src', items: [{ id: 'documents', label: 'Documents', root: src }, { id: 'fonts', label: 'Fonts', root: fonts }], apps: null, settings: { mendkit: 'settings' }, legacyPeer, onEvent: (e) => events.push(e.phase) }).done;
  // Without the technician saying so, the older pairing is never tried and nothing is sent.
  const refused = await toOld(false).then(() => null, (e: Error) => e);
  must(refused && /older MendKit/.test(refused.message) && events.includes('pairing-unanswered') && paired === 0 && got.length === 0, `a newer source fell back to the 0.20 pairing on its own: ${refused?.message}, paired ${paired}`);
  connections = 0;
  const m = await toOld(true);
  server.close();
  must(connections === 1 && paired === 1 && !sawSettings && got.length === 5 && m.copied === 5, `newer source to a 0.20 receiver: ${connections} connections, settings ${sawSettings}, files ${got.length}`);
  must(m.skippedItems?.[0]?.id === 'fonts' && /older/.test(m.skippedItems[0].reason) && events.includes('older-peer'), 'the older receiver was not explained');
  // An old sending computer, to a newer receiver.
  const dst = path.join(tmp, 'old-peer-dst');
  let destSummary: any = null;
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: (e) => e.phase === 'done' && (destSummary = e.summary), port: 0, beacon: false, allowLegacy: true });
  const ch = new Channel(net.connect(dest.port, '127.0.0.1'));
  await new Promise((r) => ch.sock.once('connect', r));
  await ch.legacyHandshake('source', dest.code);
  await ch.sendJson({ t: 'hello', name: 'old-src', features: ['hash'] });
  const welcome = await ch.recvJson('welcome');
  must(welcome.session === undefined && Array.isArray(welcome.features), 'a 0.20 sender was offered a session it does not know');
  await ch.sendJson({ t: 'manifest', items: [{ id: 'documents', label: 'Documents', files: 1, bytes: 5 }], totalBytes: 5, totalFiles: 1, apps: null });
  await ch.recvJson('ready');
  await ch.sendJson({ t: 'file', item: 'documents', rel: 'hello.txt', size: 5, mtime: Date.now() });
  const reply = await ch.recvJson('file-reply');
  must(reply.action === 'send', 'old sender not asked for the file');
  await ch.send(2, Buffer.from('hello'));
  await ch.sendJson({ t: 'file-end', sha256: sha('hello'), aborted: false });
  must((await ch.recvJson('file-ack')).ok, 'file from a 0.20 sender not saved');
  await ch.sendJson({ t: 'done' });
  await ch.recvJson('done-ack');
  ch.close();
  await sleep(100);
  must(fs.readFileSync(path.join(dst, 'hello.txt'), 'utf8') === 'hello' && destSummary?.copied === 1 && !destSummary.from, 'a 0.20 sender to a newer receiver');
  dest.stop();
  must(FEATURES.includes('hash'), 'the 0.20 feature was dropped');
  console.log('migrate core: MendKit 0.20 on either side gets the 0.20 protocol (one connection, no settings) only when the technician says so, and newer items are left out with a reason OK');
}

async function testSettingsOverLink(tmp: string): Promise<void> {
  let bundle: any = null;
  const dest = await startDestination({ name: 'new', roots: { documents: path.join(tmp, 'set-dst') }, onEvent: () => undefined, port: 0, beacon: false, onSettings: (_p, b) => (bundle = b) });
  const b = { ...emptyBundle('win32', 'old', 'ann', 'C:\\Users\\ann'), wifi: [{ ssid: 'Home', name: 'Home', hidden: false, kind: 'wpa2-psk' as const, autoConnect: true, key: 'homepass1' }], wifiKeys: true };
  const src = path.join(tmp, 'set-src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'a.txt'), 'a');
  await runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, settings: b, probeBytes: 0, onEvent: () => undefined }).done;
  dest.stop();
  must(bundle && readBundle(bundle).wifi[0].key === 'homepass1', 'the settings (with the Wi-Fi password) did not come over the encrypted link');
  // Two people's accounts in one move: the receiver is told which items are whose, and maps each to an account here.
  const mom = path.join(tmp, 'acc-mom');
  const dad = path.join(tmp, 'acc-dad');
  fs.mkdirSync(mom);
  fs.mkdirSync(dad);
  fs.writeFileSync(path.join(mom, 'letter.txt'), 'from mom');
  fs.writeFileSync(path.join(dad, 'letter.txt'), 'from dad');
  const family = path.join(tmp, 'acc-family');
  let seen: any = null;
  const d2 = await startDestination({
    name: 'new', roots: {}, onEvent: () => undefined, port: 0, beacon: false,
    rootsFor: (peer) => {
      seen = peer;
      const maps = [{ from: { name: peer.user!, home: peer.home!, platform: 'linux' as const }, to: { name: 'family', home: family, platform: 'linux' as const } }, ...(peer.accounts ?? []).map((a) => ({ from: { name: a.name, home: a.home, platform: 'linux' as const }, to: { name: 'family', home: family, platform: 'linux' as const } }))];
      const plans = planAccounts(maps);
      const roots: Record<string, string> = rootsForPlan([{ id: 'documents', label: 'Documents', root: path.join(family, 'Documents') }], plans[0]);
      for (const a of peer.accounts ?? []) Object.assign(roots, Object.fromEntries(Object.entries(rootsForPlan([{ id: 'documents', label: 'Documents', root: path.join(family, 'Documents') }], plans.find((p) => p.from.home === a.home)!)).map(([k, v]) => [`u${a.n}:${k}`, v])));
      return roots;
    },
  });
  const acc = await runSource({ host: '127.0.0.1', port: d2.port, code: d2.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: mom }, { id: 'u1:documents', label: 'Dad: Documents', root: dad }], apps: null, probeBytes: 0, info: { user: 'Mom', home: '/home/mom', platform: 'linux', accounts: [{ n: 1, name: 'Dad', home: '/home/dad' }] }, onEvent: () => undefined }).done;
  d2.stop();
  must(acc.copied === 2 && seen?.accounts?.[0]?.name === 'Dad' && fs.readFileSync(path.join(family, 'Documents', 'From Mom', 'letter.txt'), 'utf8') === 'from mom' && fs.readFileSync(path.join(family, 'Documents', 'From Dad', 'letter.txt'), 'utf8') === 'from dad', 'two accounts sent in one move did not land in their own folders');
  console.log('migrate core: settings travel once over the encrypted link, with the Wi-Fi passwords, to a MendKit that knows them; two accounts in one move land in their own folders OK');
}

/** Every call the Migrate screens make exists in the preload bridge, and every channel it uses has a handler. */
function testWiring(root: string): void {
  const ui = ['app.js', 'moveplus.js'].map((f) => fs.readFileSync(path.join(root, 'renderer', f), 'utf8')).join('\n');
  const pre = fs.readFileSync(path.join(root, 'src', 'preload', 'preload.ts'), 'utf8');
  const main = fs.readdirSync(path.join(root, 'src', 'main')).map((f) => fs.readFileSync(path.join(root, 'src', 'main', f), 'utf8')).join('\n');
  const calls = new Set([...ui.matchAll(/api\.(move\w+|mig\w+|old\w+)\(/g)].map((m) => m[1]));
  for (const c of calls) must(new RegExp(`\\b${c}: \\(`).test(pre), `the screen calls api.${c}, which the preload bridge does not offer`);
  for (const m of pre.matchAll(/ipcRenderer\.invoke\('((?:move|mig|old)-[\w-]+)'/g)) must(main.includes(`ipcMain.handle('${m[1]}'`), `${m[1]} has no handler in the main process`);
  // Wi-Fi passwords never reach the screen: the plan sent to it is built from named fields only.
  const core = fs.readFileSync(path.join(root, 'src', 'main', 'movecore.ts'), 'utf8');
  must(/const forScreen = \(e: ApplyEntry\) => \(\{ id: e\.id/.test(core) && /entries: entries\.map\(forScreen\)/.test(core), 'the settings plan is not filtered before it goes to the screen');
  // The plug-in point is used everywhere it promises: report sections, items to send and where they land, the old
  // drive, results and notes after arrival.
  for (const use of ['...REPORT_PROVIDERS.map(', 'for (const s of ITEM_SUPPLIERS) if (s.items)', 'for (const s of ITEM_SUPPLIERS) if (s.roots)', 'ITEM_SUPPLIERS.flatMap(', 'if (sup.results)', 'if (sup.afterArrival)', 'if (s.afterArrival)']) must(core.includes(use), `the plug-in lists are not used at: ${use}`);
}

export async function migrateCoreAsyncExtras(): Promise<void> {
  await testOutlookOpenPst();
}

if (require.main === module) {
  migrateCoreTests(path.join(__dirname, '..', '..'))
    .then(migrateCoreAsyncExtras)
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
