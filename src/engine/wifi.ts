/**
 * Saved Wi-Fi networks moved to a new computer.
 *
 * The rules for the passwords (keys):
 *  - They travel only over the encrypted live link between two MendKit copies (Migrate over the network).
 *  - A drive backup holds them only when the person ticks the option that says they will be readable by anyone
 *    who has the drive. Otherwise the backup holds the network names only (stripKeys).
 *  - They are never written to a log, a report or the job history, and the files a system exports them to
 *    are deleted straight after they are read (see src/main/moveprobe.ts).
 *  - Work and school networks (802.1X, "Enterprise") sign in with each person's own account: there is no
 *    shared password to move, so they are listed for the person to join again.
 */

export type WifiKind = 'open' | 'wep' | 'wpa-psk' | 'wpa2-psk' | 'wpa3-sae' | 'owe' | 'enterprise';

export interface WifiProfile {
  /** The network's name as it is broadcast (or not, when hidden). */
  ssid: string;
  /** The saved profile's own name, which is usually the same as the SSID. */
  name: string;
  /** The network does not broadcast its name, so the computer has to look for it by name. */
  hidden: boolean;
  kind: WifiKind;
  autoConnect: boolean;
  /** The shared password, when it was read and may travel. Null when it is not known. Never logged. */
  key?: string | null;
  /** Enterprise networks: the sign-in method (PEAP, TLS, TTLS) for the report. Never a password. */
  eap?: string;
  /** Windows to Windows, enterprise networks only: the original profile (it holds no password). */
  winXml?: string;
}

const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
export const xmlEscape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);

const tag = (xml: string, t: string): string | null => {
  const m = new RegExp(`<(?:\\w+:)?${t}(?:\\s[^>]*)?>([^<]*)</(?:\\w+:)?${t}>`).exec(xml);
  return m ? unxml(m[1]) : null;
};

/** The SSID from a profile: the hex form when present (exact bytes, any characters), else the name. */
function ssidOf(xml: string): string | null {
  const block = /<SSID>([\s\S]*?)<\/SSID>/.exec(xml)?.[1] ?? '';
  const hex = tag(block, 'hex');
  if (hex && /^([0-9a-f]{2})+$/i.test(hex)) {
    const b = Buffer.from(hex, 'hex');
    const text = b.toString('utf8');
    // Not valid UTF-8 (an old router's Latin-1 name): fall back to the readable name.
    if (!text.includes('�')) return text;
  }
  return tag(block, 'name');
}

/** One Windows profile as exported by `netsh wlan export profile [key=clear]`. Null when it is not a Wi-Fi profile. */
export function parseWindowsProfile(xml: string): WifiProfile | null {
  if (!/<WLANProfile/.test(xml)) return null;
  const name = tag(xml, 'name');
  const ssid = ssidOf(xml) ?? name;
  if (!name || !ssid) return null;
  const auth = (tag(xml, 'authentication') ?? 'open').toUpperCase();
  const enc = (tag(xml, 'encryption') ?? 'none').toUpperCase();
  const oneX = tag(xml, 'useOneX') === 'true';
  let kind: WifiKind;
  if (oneX || ['WPA', 'WPA2', 'WPA3', 'WPA3ENT', 'WPA3ENT192'].includes(auth)) kind = 'enterprise';
  else if (auth === 'WPA3SAE') kind = 'wpa3-sae';
  else if (auth === 'WPA2PSK') kind = 'wpa2-psk';
  else if (auth === 'WPAPSK') kind = 'wpa-psk';
  else if (auth === 'OWE') kind = 'owe';
  else if (auth === 'SHARED' || enc === 'WEP') kind = 'wep';
  else kind = 'open';
  // Without key=clear, or for a profile this account may not read, the key is stored encrypted.
  const key = tag(xml, 'protected') === 'false' ? tag(xml, 'keyMaterial') : null;
  const eapType = /<Type[^>]*>(\d+)<\/Type>/.exec(xml)?.[1];
  const eap = kind === 'enterprise' ? ({ '13': 'TLS', '21': 'TTLS', '25': 'PEAP', '43': 'EAP-FAST' } as Record<string, string>)[eapType ?? ''] ?? '802.1X' : undefined;
  return {
    ssid,
    name,
    hidden: tag(xml, 'nonBroadcast') === 'true',
    kind,
    autoConnect: (tag(xml, 'connectionMode') ?? 'auto') === 'auto',
    key: kind === 'open' || kind === 'owe' || kind === 'enterprise' ? null : key,
    ...(eap ? { eap } : {}),
    ...(kind === 'enterprise' ? { winXml: xml.replace(/<sharedKey>[\s\S]*?<\/sharedKey>/g, '') } : {}),
  };
}

/** True when a network needs a shared password to join. */
export const needsKey = (p: Pick<WifiProfile, 'kind'>): boolean => p.kind === 'wep' || p.kind === 'wpa-psk' || p.kind === 'wpa2-psk' || p.kind === 'wpa3-sae';

/** A WPA passphrase is 8 to 63 printable characters, or exactly 64 hex digits (the raw key). */
export function validKey(p: Pick<WifiProfile, 'kind'>, key: string): boolean {
  if (p.kind === 'wep') return /^([\x20-\x7e]{5}|[\x20-\x7e]{13}|[0-9a-f]{10}|[0-9a-f]{26})$/i.test(key);
  if (!needsKey(p)) return false;
  return (key.length >= 8 && key.length <= 63 && !/[\0\r\n]/.test(key)) || /^[0-9a-f]{64}$/i.test(key);
}

/**
 * Builds a Windows profile for `netsh wlan add profile`. Every name is written in hex as well, so names with
 * accents, emoji, quotes, "&" or "<" arrive exactly. Enterprise networks from Windows keep their own profile.
 * Returns null when the network cannot be added this way (no key for a network that needs one, enterprise
 * networks from another system).
 */
export function windowsProfileXml(p: WifiProfile): string | null {
  if (p.kind === 'enterprise') return p.winXml && /<WLANProfile/.test(p.winXml) ? p.winXml : null;
  if (needsKey(p) && (!p.key || !validKey(p, p.key))) return null;
  const auth = { open: 'open', owe: 'OWE', wep: 'open', 'wpa-psk': 'WPAPSK', 'wpa2-psk': 'WPA2PSK', 'wpa3-sae': 'WPA3SAE' }[p.kind];
  const enc = { open: 'none', owe: 'AES', wep: 'WEP', 'wpa-psk': 'TKIP', 'wpa2-psk': 'AES', 'wpa3-sae': 'AES' }[p.kind];
  const hex = Buffer.from(p.ssid, 'utf8').toString('hex').toUpperCase();
  const keyType = p.kind === 'wep' || /^[0-9a-f]{64}$/i.test(p.key ?? '') ? 'networkKey' : 'passPhrase';
  const shared = needsKey(p) ? `<sharedKey><keyType>${keyType}</keyType><protected>false</protected><keyMaterial>${xmlEscape(p.key!)}</keyMaterial></sharedKey>` : '';
  return [
    '<?xml version="1.0"?>',
    '<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">',
    `<name>${xmlEscape(p.name || p.ssid)}</name>`,
    `<SSIDConfig><SSID><hex>${hex}</hex><name>${xmlEscape(p.ssid)}</name></SSID><nonBroadcast>${p.hidden ? 'true' : 'false'}</nonBroadcast></SSIDConfig>`,
    '<connectionType>ESS</connectionType>',
    `<connectionMode>${p.autoConnect ? 'auto' : 'manual'}</connectionMode>`,
    `<MSM><security><authEncryption><authentication>${auth}</authentication><encryption>${enc}</encryption><useOneX>false</useOneX></authEncryption>${shared}</security></MSM>`,
    '</WLANProfile>',
  ].join('\n');
}

/** The security word macOS's `networksetup -addpreferredwirelessnetworkatindex` takes, or null when it cannot add it. */
export function macSecurity(p: WifiProfile): string | null {
  return ({ open: 'OPEN', owe: null, wep: 'WEP', 'wpa-psk': 'WPA', 'wpa2-psk': 'WPA2', 'wpa3-sae': 'WPA3', enterprise: null } as Record<WifiKind, string | null>)[p.kind];
}

/**
 * Splits one line of `nmcli -t` output into fields. nmcli's terse mode escapes ":" and "\" inside a value
 * with a backslash, so a network called "Cafe: 2.4" stays one field.
 */
export function nmFieldsTerse(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length) cur += line[++i];
    else if (c === ':') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out;
}

/**
 * One NetworkManager Wi-Fi connection from `nmcli -t [-s] -f <fields> connection show uuid <uuid>`, whose
 * lines read "802-11-wireless.ssid:Home". Without permission to read secrets the password lines are empty.
 */
export function parseNmcliShow(text: string, conName: string): WifiProfile | null {
  const f = new Map<string, string>();
  for (const line of text.split('\n')) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    f.set(line.slice(0, i).trim().toLowerCase(), nmFieldsTerse(line.slice(i + 1)).join(':').trim());
  }
  const ssid = f.get('802-11-wireless.ssid') ?? '';
  if (!ssid) return null;
  return fromNm(conName, ssid, f.get('802-11-wireless.hidden') ?? '', f.get('connection.autoconnect') ?? 'yes', f.get('802-11-wireless-security.key-mgmt') ?? '', f.get('802-11-wireless-security.psk') ?? '', f.get('802-11-wireless-security.wep-key0') ?? '', f.get('802-1x.eap') ?? '');
}

function fromNm(name: string, ssid: string, hidden: string, auto: string, mgmt: string, psk: string, wep: string, eap: string): WifiProfile {
  const m = mgmt.toLowerCase();
  const kind: WifiKind = m === 'wpa-eap' || m === 'ieee8021x' || m === 'wpa-eap-suite-b-192' ? 'enterprise' : m === 'sae' ? 'wpa3-sae' : m === 'wpa-psk' ? 'wpa2-psk' : m === 'owe' ? 'owe' : m === 'none' && wep ? 'wep' : m === 'none' ? 'wep' : 'open';
  const key = kind === 'wep' ? wep || null : needsKey({ kind }) ? psk || null : null;
  return { ssid, name: name || ssid, hidden: /^(yes|true)$/i.test(hidden), kind, autoConnect: !/^(no|false)$/i.test(auto), key, ...(kind === 'enterprise' ? { eap: (eap.split(/[,;]/)[0] || '802.1X').toUpperCase() } : {}) };
}

/** A NetworkManager keyfile (/etc/NetworkManager/system-connections/*.nmconnection), as found on an old Linux drive. */
export function parseNmKeyfile(text: string): WifiProfile | null {
  const sec: Record<string, Record<string, string>> = {};
  let cur = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const s = /^\[(.+)\]$/.exec(line);
    if (s) {
      cur = s[1].toLowerCase();
      sec[cur] ??= {};
      continue;
    }
    const i = line.indexOf('=');
    if (i > 0 && cur) sec[cur][line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  const conn = sec.connection ?? {};
  if ((conn.type ?? '') !== 'wifi' && (conn.type ?? '') !== '802-11-wireless') return null;
  const w = sec.wifi ?? sec['802-11-wireless'] ?? {};
  // A keyfile SSID may be plain text or a list of byte values ("72;111;109;101;").
  let ssid = w.ssid ?? '';
  if (/^(\d+;)+$/.test(ssid)) ssid = Buffer.from(ssid.split(';').filter(Boolean).map(Number)).toString('utf8');
  if (!ssid) return null;
  const ws = sec['wifi-security'] ?? sec['802-11-wireless-security'] ?? {};
  return fromNm(conn.id ?? ssid, ssid, w.hidden ?? '', conn.autoconnect ?? 'true', ws['key-mgmt'] ?? '', ws.psk ?? '', ws['wep-key0'] ?? '', (sec['802-1x'] ?? {}).eap ?? '');
}

/**
 * Arguments for `nmcli connection add` that create the network. Null when it cannot be added this way. The
 * password is passed to nmcli directly (no shell); NetworkManager has no way to read it from a file, so other
 * accounts on the new computer could see it in the list of running programs for the moment nmcli runs.
 */
export function nmcliAddArgs(p: WifiProfile): string[] | null {
  if (p.kind === 'enterprise' || p.kind === 'owe') return null;
  if (needsKey(p) && (!p.key || !validKey(p, p.key))) return null;
  const sec =
    p.kind === 'wpa-psk' || p.kind === 'wpa2-psk'
      ? ['wifi-sec.key-mgmt', 'wpa-psk', 'wifi-sec.psk', p.key!]
      : p.kind === 'wpa3-sae'
        ? ['wifi-sec.key-mgmt', 'sae', 'wifi-sec.psk', p.key!]
        : p.kind === 'wep'
          ? ['wifi-sec.key-mgmt', 'none', 'wifi-sec.wep-key0', p.key!, 'wifi-sec.wep-key-type', /^([0-9a-f]{10}|[0-9a-f]{26})$/i.test(p.key!) ? '1' : '2']
          : [];
  return ['connection', 'add', 'type', 'wifi', 'con-name', p.name || p.ssid, 'ifname', '*', 'ssid', p.ssid, ...(p.hidden ? ['802-11-wireless.hidden', 'yes'] : []), 'connection.autoconnect', p.autoConnect ? 'yes' : 'no', ...sec];
}

/** The same list with every password removed: what a drive backup holds unless the person chose otherwise. */
export function stripKeys(list: WifiProfile[]): WifiProfile[] {
  return list.map((p) => ({ ...p, key: null }));
}

/** May the passwords go with this kind of move? See the rules at the top of this file. */
export function keysMayTravel(how: 'network' | 'drive' | 'olddrive', personTickedReadableOnDrive = false): boolean {
  if (how === 'network') return true;
  if (how === 'drive') return personTickedReadableOnDrive === true;
  // Read from the old drive itself and used straight away on this computer, never written anywhere.
  return true;
}

/** What will happen to one network, in plain words, for the pre-move report. */
export function wifiPlan(p: WifiProfile, target: 'win32' | 'darwin' | 'linux', keysCome: boolean): { verdict: 'move' | 'manual'; detail: string; after?: string } {
  const label = p.hidden ? `${p.ssid} (hidden network)` : p.ssid;
  if (p.kind === 'enterprise') return { verdict: 'manual', detail: `${label} is a work or school network (${p.eap ?? '802.1X'}): each person signs in with their own account, so there is no shared password to move.`, after: `Join ${p.ssid} from the Wi-Fi menu and sign in with the work or school account.` };
  if (p.kind === 'owe' && target !== 'win32') return { verdict: 'manual', detail: `${label} uses Enhanced Open, which this system adds by itself when you join it.`, after: `Join ${p.ssid} from the Wi-Fi menu.` };
  if (!needsKey(p)) return { verdict: 'move', detail: `${label} has no password and is added as it is.` };
  if (!keysCome || !p.key) return { verdict: 'manual', detail: `${label}: the name moves, the password does not${keysCome ? ' (the old computer did not hand it over)' : ''}.`, after: `Join ${p.ssid} from the Wi-Fi menu and type its password (it is often on a sticker on the router).` };
  if (!validKey(p, p.key)) return { verdict: 'manual', detail: `${label}: the saved password is not one a new computer accepts.`, after: `Join ${p.ssid} from the Wi-Fi menu and type its password.` };
  if (target === 'darwin' && !macSecurity(p)) return { verdict: 'manual', detail: `${label}: this kind of network cannot be added on a Mac from outside the Wi-Fi menu.`, after: `Join ${p.ssid} from the Wi-Fi menu.` };
  return { verdict: 'move', detail: `${label} is added with its password${p.hidden ? '; the computer will look for it by name' : ''}.` };
}
