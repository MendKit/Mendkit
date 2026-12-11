/**
 * The answer file (autounattend.xml) for a Windows 10 or 11 install USB, built from the technician's choices,
 * and a check of the result against the parts of Microsoft's unattend schema it uses.
 *
 * What it never does: choose or wipe a disk. There is no DiskConfiguration, so Windows Setup always stops at
 * "Where do you want to install Windows?" and the technician picks the drive.
 *
 * Reference: learn.microsoft.com/windows-hardware/customize/desktop/unattend (components named below).
 */

export interface UnattendOptions {
  /** Local account made by the answer file, or the customer signs in with a Microsoft account during setup. */
  account: { kind: 'local'; name: string; password?: string; changeAtFirstSignIn?: boolean } | { kind: 'microsoft' };
  /** Skip the privacy, licence and OEM pages, with the optional data settings off. */
  skipPrivacy: boolean;
  /** The language of the Windows ISO (Setup's own language must match it). */
  uiLanguage: string;
  /** Region format and system locale, such as en-US. */
  locale: string;
  /** Keyboard (input locale), such as 0409:00000409 or en-US. */
  keyboard: string;
  /** Windows time zone name, such as Pacific Standard Time. */
  timeZone: string;
  /** Stop the "suggested" consumer apps Windows installs by itself, where Windows allows it. */
  noBloat: boolean;
  /** Skip Windows 11's TPM, Secure Boot, memory and processor checks. Microsoft does not support this. */
  win11Bypass: boolean;
  /** '' lets Setup ask (or use the key in the computer's firmware). */
  edition?: '' | 'home' | 'pro';
  /** '' for a name Windows makes up. */
  computerName?: string;
  /** Run the shop's setup profile once at first sign-in: the folder name under MendKit-Setup on the stick. */
  setupKit?: string;
  arch?: 'amd64' | 'arm64';
}

export const PASSES = ['windowsPE', 'offlineServicing', 'generalize', 'specialize', 'auditSystem', 'auditUser', 'oobeSystem'];

/** Microsoft's generic installation keys: they choose the edition to install and do not activate anything. */
export const GENERIC_KEYS: Record<'home' | 'pro', string> = { home: 'YTMG3-N6DKC-DKB77-7M9GH-8HVX7', pro: 'VK7JG-NPHTM-C97JM-9MPGT-3V66T' };

/** Regions offered on the screen: [locale, name, default keyboard]. */
export const REGIONS: [string, string, string][] = [
  ['en-US', 'English (United States)', '0409:00000409'],
  ['en-CA', 'English (Canada)', '1009:00000409'],
  ['en-GB', 'English (United Kingdom)', '0809:00000809'],
  ['en-IE', 'English (Ireland)', '1809:00001809'],
  ['en-AU', 'English (Australia)', '0c09:00000409'],
  ['en-NZ', 'English (New Zealand)', '1409:00000409'],
  ['en-IN', 'English (India)', '4009:00004009'],
  ['fr-CA', 'French (Canada)', '0c0c:00001009'],
  ['fr-FR', 'French (France)', '040c:0000040c'],
  ['fr-BE', 'French (Belgium)', '080c:0000080c'],
  ['de-DE', 'German (Germany)', '0407:00000407'],
  ['de-CH', 'German (Switzerland)', '0807:00000807'],
  ['es-ES', 'Spanish (Spain)', '0c0a:0000040a'],
  ['es-MX', 'Spanish (Mexico)', '080a:0000080a'],
  ['it-IT', 'Italian (Italy)', '0410:00000410'],
  ['pt-BR', 'Portuguese (Brazil)', '0416:00000416'],
  ['pt-PT', 'Portuguese (Portugal)', '0816:00000816'],
  ['nl-NL', 'Dutch (Netherlands)', '0413:00020409'],
  ['sv-SE', 'Swedish (Sweden)', '041d:0000041d'],
  ['nb-NO', 'Norwegian (Norway)', '0414:00000414'],
  ['da-DK', 'Danish (Denmark)', '0406:00000406'],
  ['fi-FI', 'Finnish (Finland)', '040b:0000040b'],
  ['pl-PL', 'Polish (Poland)', '0415:00000415'],
];

/** Keyboards offered on the screen: [input locale, name]. */
export const KEYBOARDS: [string, string][] = [
  ['0409:00000409', 'US'],
  ['0409:00020409', 'US International'],
  ['0809:00000809', 'United Kingdom'],
  ['1809:00001809', 'Irish'],
  ['1009:00011009', 'Canadian Multilingual Standard'],
  ['0c0c:00001009', 'Canadian French'],
  ['040c:0000040c', 'French'],
  ['080c:0000080c', 'Belgian French'],
  ['0407:00000407', 'German'],
  ['0807:00000807', 'Swiss German'],
  ['0c0a:0000040a', 'Spanish'],
  ['080a:0000080a', 'Latin American'],
  ['0410:00000410', 'Italian'],
  ['0416:00000416', 'Portuguese (Brazil, ABNT2)'],
  ['0816:00000816', 'Portuguese'],
  ['041d:0000041d', 'Swedish'],
  ['0414:00000414', 'Norwegian'],
  ['0406:00000406', 'Danish'],
  ['040b:0000040b', 'Finnish'],
  ['0415:00000415', 'Polish (Programmers)'],
  ['4009:00004009', 'India'],
];

/** Windows time zone names offered on the screen, with the IANA name that maps to each (for the default). */
export const TIME_ZONES: [string, string][] = [
  ['Hawaiian Standard Time', 'Pacific/Honolulu'],
  ['Alaskan Standard Time', 'America/Anchorage'],
  ['Pacific Standard Time', 'America/Los_Angeles'],
  ['US Mountain Standard Time', 'America/Phoenix'],
  ['Mountain Standard Time', 'America/Denver'],
  ['Central Standard Time', 'America/Chicago'],
  ['Eastern Standard Time', 'America/New_York'],
  ['Atlantic Standard Time', 'America/Halifax'],
  ['Newfoundland Standard Time', 'America/St_Johns'],
  ['Central Standard Time (Mexico)', 'America/Mexico_City'],
  ['SA Pacific Standard Time', 'America/Bogota'],
  ['E. South America Standard Time', 'America/Sao_Paulo'],
  ['Argentina Standard Time', 'America/Argentina/Buenos_Aires'],
  ['UTC', 'UTC'],
  ['GMT Standard Time', 'Europe/London'],
  ['W. Europe Standard Time', 'Europe/Berlin'],
  ['Romance Standard Time', 'Europe/Paris'],
  ['Central Europe Standard Time', 'Europe/Budapest'],
  ['Central European Standard Time', 'Europe/Warsaw'],
  ['GTB Standard Time', 'Europe/Athens'],
  ['FLE Standard Time', 'Europe/Helsinki'],
  ['E. Europe Standard Time', 'Europe/Chisinau'],
  ['Russian Standard Time', 'Europe/Moscow'],
  ['South Africa Standard Time', 'Africa/Johannesburg'],
  ['Arabian Standard Time', 'Asia/Dubai'],
  ['India Standard Time', 'Asia/Kolkata'],
  ['Singapore Standard Time', 'Asia/Singapore'],
  ['China Standard Time', 'Asia/Shanghai'],
  ['Korea Standard Time', 'Asia/Seoul'],
  ['Tokyo Standard Time', 'Asia/Tokyo'],
  ['W. Australia Standard Time', 'Australia/Perth'],
  ['Cen. Australia Standard Time', 'Australia/Adelaide'],
  ['E. Australia Standard Time', 'Australia/Brisbane'],
  ['AUS Eastern Standard Time', 'Australia/Sydney'],
  ['New Zealand Standard Time', 'Pacific/Auckland'],
];

/** The Windows time zone for an IANA name (the technician's own computer), or Pacific if it is not in the list. */
export function windowsTimeZone(iana: string): string {
  return TIME_ZONES.find(([, i]) => i === iana)?.[0] ?? 'Pacific Standard Time';
}

/**
 * How Windows Setup stores a password that is not in plain text: base64 of the UTF-16LE text of the password
 * followed by the element's name ("Password"). This only keeps it from being read at a glance; anyone with the
 * stick can decode it. The screen says so.
 */
export function encodePassword(password: string, element = 'Password'): string {
  return Buffer.from(password + element, 'utf16le').toString('base64');
}

/** Problems with the choices themselves, in plain words, before any file is made. */
export function optionProblems(o: UnattendOptions): string[] {
  const out: string[] = [];
  if (o.account.kind === 'local') {
    const n = o.account.name;
    if (!n || n.length > 20) out.push('The account name must be 1 to 20 characters.');
    if (/["/\\[\]:;|=,+*?<>@%]/.test(n) || /^\.+$|^\s|\s$/.test(n)) out.push('The account name cannot use " / \\ [ ] : ; | = , + * ? < > @ %, be only dots, or start or end with a space.');
    if (n.includes('$$')) out.push('The account name cannot contain "$$" (Ventoy would read it as one of its variables).');
    if (/^(administrator|guest|defaultaccount|wdagutilityaccount|system|none)$/i.test(n)) out.push(`"${n}" is a name Windows keeps for itself. Choose another.`);
    if (o.account.password && o.account.password.length > 127) out.push('The password must be at most 127 characters.');
    if (o.account.changeAtFirstSignIn && o.account.password) out.push('Choose either a password, or "the customer chooses a password at first sign-in", not both.');
  }
  if (o.computerName && (!/^[A-Za-z0-9-]{1,15}$/.test(o.computerName) || /^\d+$/.test(o.computerName))) out.push('The computer name must be 1 to 15 letters, digits or hyphens, and not only digits.');
  if (!REGIONS.some(([l]) => l === o.locale) && !/^[a-z]{2,3}-[A-Z]{2}$/.test(o.locale)) out.push('Choose a region from the list.');
  if (!/^([0-9a-fA-F]{4}:[0-9a-fA-F]{8}|[a-z]{2,3}-[A-Za-z]{2,4})$/.test(o.keyboard)) out.push('Choose a keyboard from the list.');
  if (!TIME_ZONES.some(([t]) => t === o.timeZone)) out.push('Choose a time zone from the list.');
  if (!/^[a-z]{2,3}-[a-z]{2,4}$/i.test(o.uiLanguage)) out.push('The language of the Windows ISO could not be read.');
  if (o.setupKit && !/^[A-Za-z0-9_-]{1,40}$/.test(o.setupKit)) out.push('The setup kit folder name is not valid.');
  return out;
}

const x = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const comp = (name: string, arch: string, body: string) => `    <component name="${name}" processorArchitecture="${arch}" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">\n${body}    </component>\n`;
const el = (indent: number, name: string, value: string) => `${' '.repeat(indent)}<${name}>${x(value)}</${name}>\n`;

/** The commands that skip Windows 11's hardware checks during Setup, and let later feature updates install. */
export const WIN11_BYPASS_PE = ['BypassTPMCheck', 'BypassSecureBootCheck', 'BypassRAMCheck', 'BypassCPUCheck', 'BypassStorageCheck'].map((v) => `reg.exe add "HKLM\\SYSTEM\\Setup\\LabConfig" /v ${v} /t REG_DWORD /d 1 /f`);
export const WIN11_BYPASS_LATER = 'reg.exe add "HKLM\\SYSTEM\\Setup\\MoSetup" /v AllowUpgradesWithUnsupportedTPMOrCPU /t REG_DWORD /d 1 /f';

/** The values that stop Windows installing "suggested" apps by itself, set for every new account (the default profile). */
export const NO_BLOAT_VALUES = ['ContentDeliveryAllowed', 'FeatureManagementEnabled', 'OemPreInstalledAppsEnabled', 'PreInstalledAppsEnabled', 'PreInstalledAppsEverEnabled', 'SilentInstalledAppsEnabled', 'SoftLandingEnabled', 'SubscribedContentEnabled', 'SystemPaneSuggestionsEnabled'];

/** Finds the stick by its marker file and copies the setup kit to %SystemDrive%\MendKit. Runs once, in the specialize pass. */
export function copyKitCommand(kit: string): string {
  return `cmd.exe /c (for %d in (D E F G H I J K L M N O P Q R S T U V W X Y Z) do @if exist "%d:\\MendKit-Setup\\${kit}\\kit.txt" robocopy "%d:\\MendKit-Setup\\${kit}" "%SystemDrive%\\MendKit" /E /R:1 /W:1 /NP >nul) & exit /b 0`;
}

/** The answer file. Throws with the problems in plain words when a choice is not valid. */
export function buildUnattend(o: UnattendOptions): string {
  const bad = optionProblems(o);
  if (bad.length) throw new Error(bad.join(' '));
  const arch = o.arch ?? 'amd64';
  const local = o.account.kind === 'local' ? o.account : null;
  let pe = '';
  pe += comp('Microsoft-Windows-International-Core-WinPE', arch, `      <SetupUILanguage>\n${el(8, 'UILanguage', o.uiLanguage)}      </SetupUILanguage>\n${el(6, 'InputLocale', o.keyboard)}${el(6, 'SystemLocale', o.locale)}${el(6, 'UILanguage', o.uiLanguage)}${el(6, 'UserLocale', o.locale)}`);
  let setup = '';
  if (o.win11Bypass) {
    setup += '      <RunSynchronous>\n';
    WIN11_BYPASS_PE.forEach((cmd, i) => (setup += `        <RunSynchronousCommand wcm:action="add">\n${el(10, 'Order', String(i + 1))}${el(10, 'Path', cmd)}${el(10, 'Description', 'Skip a Windows 11 hardware check (chosen by the technician)')}        </RunSynchronousCommand>\n`));
    setup += '      </RunSynchronous>\n';
  }
  setup += '      <UserData>\n';
  if (o.edition) setup += `        <ProductKey>\n${el(10, 'Key', GENERIC_KEYS[o.edition])}${el(10, 'WillShowUI', 'OnError')}        </ProductKey>\n`;
  setup += `${el(8, 'AcceptEula', 'true')}      </UserData>\n`;
  pe += comp('Microsoft-Windows-Setup', arch, setup);

  // specialize: runs in the installed Windows before the first sign-in, as the system.
  const special: string[] = [];
  if (o.win11Bypass) special.push(WIN11_BYPASS_LATER);
  if (o.noBloat) {
    special.push('reg.exe add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\CloudContent" /v DisableWindowsConsumerFeatures /t REG_DWORD /d 1 /f');
    special.push('reg.exe load "HKU\\MendKitDefault" "%SystemDrive%\\Users\\Default\\NTUSER.DAT"');
    for (const v of NO_BLOAT_VALUES) special.push(`reg.exe add "HKU\\MendKitDefault\\Software\\Microsoft\\Windows\\CurrentVersion\\ContentDeliveryManager" /v ${v} /t REG_DWORD /d 0 /f`);
    special.push('reg.exe unload "HKU\\MendKitDefault"');
  }
  let spec = '';
  let shellSpec = '';
  if (o.computerName) shellSpec += el(6, 'ComputerName', o.computerName);
  if (shellSpec) spec += comp('Microsoft-Windows-Shell-Setup', arch, shellSpec);
  if (o.setupKit) special.push(copyKitCommand(o.setupKit));
  const specialCmds: string[] = special.map((c) => x(c));
  if (specialCmds.length) {
    let d = '      <RunSynchronous>\n';
    specialCmds.forEach((cmd, i) => (d += `        <RunSynchronousCommand wcm:action="add">\n${' '.repeat(10)}<Order>${i + 1}</Order>\n${' '.repeat(10)}<Path>${cmd}</Path>\n        </RunSynchronousCommand>\n`));
    d += '      </RunSynchronous>\n';
    spec += comp('Microsoft-Windows-Deployment', arch, d);
  }

  // oobeSystem: the first-start pages.
  let oobe = comp('Microsoft-Windows-International-Core', arch, `${el(6, 'InputLocale', o.keyboard)}${el(6, 'SystemLocale', o.locale)}${el(6, 'UILanguage', o.uiLanguage)}${el(6, 'UserLocale', o.locale)}`);
  let sh = '';
  const pw = (value: string | undefined) => (value ? `<Value>${encodePassword(value)}</Value>\n${' '.repeat(12)}<PlainText>false</PlainText>` : `<Value></Value>\n${' '.repeat(12)}<PlainText>true</PlainText>`);
  const first: { cmd: string; what: string }[] = [];
  if (o.setupKit) first.push({ cmd: 'cmd.exe /c if exist "%SystemDrive%\\MendKit\\first-logon.cmd" call "%SystemDrive%\\MendKit\\first-logon.cmd"', what: 'Run the shop setup profile once (MendKit)' });
  if (local?.changeAtFirstSignIn) first.push({ cmd: `net.exe user "${local.name}" /logonpasswordchg:yes`, what: 'Ask for a new password at the next sign-in' });
  if (local) {
    // One automatic sign-in, so the first-sign-in commands run without anyone typing a password.
    sh += `      <AutoLogon>\n        <Password>\n${' '.repeat(12)}${pw(local.password)}\n        </Password>\n${el(8, 'Enabled', 'true')}${el(8, 'LogonCount', '1')}${el(8, 'Username', local.name)}      </AutoLogon>\n`;
  }
  if (first.length) {
    sh += '      <FirstLogonCommands>\n';
    first.forEach((f, i) => (sh += `        <SynchronousCommand wcm:action="add">\n${el(10, 'CommandLine', f.cmd)}${el(10, 'Description', f.what)}${el(10, 'Order', String(i + 1))}        </SynchronousCommand>\n`));
    sh += '      </FirstLogonCommands>\n';
  }
  let ob = '';
  if (o.skipPrivacy) ob += el(8, 'HideEULAPage', 'true') + el(8, 'HideOEMRegistrationScreen', 'true');
  if (local) ob += el(8, 'HideOnlineAccountScreens', 'true') + el(8, 'HideWirelessSetupInOOBE', 'true');
  if (o.skipPrivacy) ob += el(8, 'ProtectYourPC', '3');
  if (ob) sh += `      <OOBE>\n${ob}      </OOBE>\n`;
  sh += el(6, 'TimeZone', o.timeZone);
  if (local) {
    sh += `      <UserAccounts>\n        <LocalAccounts>\n          <LocalAccount wcm:action="add">\n            <Password>\n${' '.repeat(14)}${pw(local.password).replace(/\n {12}/, `\n${' '.repeat(14)}`)}\n            </Password>\n${el(12, 'Description', 'Made by the shop during setup')}${el(12, 'DisplayName', local.name)}${el(12, 'Group', 'Administrators')}${el(12, 'Name', local.name)}          </LocalAccount>\n        </LocalAccounts>\n      </UserAccounts>\n`;
  }
  oobe += comp('Microsoft-Windows-Shell-Setup', arch, sh);

  const settings = [`  <settings pass="windowsPE">\n${pe}  </settings>\n`, spec ? `  <settings pass="specialize">\n${spec}  </settings>\n` : '', `  <settings pass="oobeSystem">\n${oobe}  </settings>\n`];
  return `<?xml version="1.0" encoding="utf-8"?>\n<!-- Made by MendKit. Windows Setup still asks which drive to install on: this file never chooses or erases a disk. -->\n<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">\n${settings.join('')}</unattend>\n`;
}

/** The answer file with any password replaced, for showing on screen or in a log. */
export function redactUnattend(xml: string): string {
  return xml.replace(/(<Password>\s*<Value>)[^<]*(<\/Value>)/g, '$1(hidden)$2');
}

// ---------- A small XML reader, enough for answer files ----------

export interface XNode {
  name: string;
  attrs: Record<string, string>;
  kids: XNode[];
  text: string;
}

const unx = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d))).replace(/&amp;/g, '&');

/** Parses well-formed XML. Throws with the reason and the position when it is not. */
export function parseXml(text: string): XNode {
  let i = 0;
  const fail = (why: string): never => {
    throw new Error(`Not valid XML at character ${i}: ${why}`);
  };
  const skipMisc = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i])) i++;
      if (text.startsWith('<?', i)) {
        const e = text.indexOf('?>', i);
        if (e < 0) fail('unclosed <?');
        i = e + 2;
      } else if (text.startsWith('<!--', i)) {
        const e = text.indexOf('-->', i);
        if (e < 0) fail('unclosed comment');
        i = e + 3;
      } else return;
    }
  };
  const parseEl = (): XNode => {
    if (text[i] !== '<') fail('expected <');
    i++;
    const nm = /^[A-Za-z_][\w.:-]*/.exec(text.slice(i));
    if (!nm) fail('bad element name');
    const node: XNode = { name: nm![0], attrs: {}, kids: [], text: '' };
    i += nm![0].length;
    for (;;) {
      while (/\s/.test(text[i] ?? '')) i++;
      if (text.startsWith('/>', i)) {
        i += 2;
        return node;
      }
      if (text[i] === '>') {
        i++;
        break;
      }
      const an = /^([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/.exec(text.slice(i));
      if (!an) fail(`bad attribute in <${node.name}>`);
      if (an![1] in node.attrs) fail(`attribute ${an![1]} given twice`);
      node.attrs[an![1]] = unx(an![3] ?? an![4] ?? '');
      i += an![0].length;
    }
    for (;;) {
      const lt = text.indexOf('<', i);
      if (lt < 0) fail(`<${node.name}> is not closed`);
      const chunk = text.slice(i, lt);
      if (/&(?!(lt|gt|amp|quot|apos|#\d+);)/.test(chunk)) fail('a bare & in text');
      node.text += unx(chunk);
      i = lt;
      if (text.startsWith('<!--', i)) {
        const e = text.indexOf('-->', i);
        if (e < 0) fail('unclosed comment');
        i = e + 3;
      } else if (text.startsWith('</', i)) {
        const close = new RegExp(`^</${node.name.replace(/[.]/g, '\\.')}\\s*>`).exec(text.slice(i));
        if (!close) fail(`</${node.name}> expected`);
        i += close![0].length;
        node.text = node.text.trim();
        return node;
      } else node.kids.push(parseEl());
    }
  };
  skipMisc();
  const root = parseEl();
  skipMisc();
  if (i < text.length) fail('text after the end of the document');
  return root;
}

// ---------- The schema subset the answer file is checked against ----------

type Kind = 'string' | 'bool' | 'int' | 'locale' | 'keyboard';
interface Spec {
  kind?: Kind;
  max?: number;
  values?: string[];
  /** A list item: needs wcm:action="add" and a unique Order. */
  item?: boolean;
  /** May be empty. */
  empty?: boolean;
  kids?: Record<string, Spec>;
}
const S = (max?: number, empty = false): Spec => ({ kind: 'string', max, empty });
const B: Spec = { kind: 'bool' };
const I: Spec = { kind: 'int' };
const PASSWORD: Spec = { kids: { Value: S(undefined, true), PlainText: B } };
const RUN_SYNC_PE: Spec = { kids: { RunSynchronousCommand: { item: true, kids: { Order: I, Path: S(), Description: S(256, true), WillReboot: { kind: 'string', values: ['Always', 'Never', 'OnRequest'] }, Credentials: { kids: { Domain: S(), Password: S(), Username: S() } } } } } };
const RUN_SYNC_DEPLOY: Spec = { kids: { RunSynchronousCommand: { item: true, kids: { Order: I, Path: S(259), Description: S(256, true), WillReboot: { kind: 'string', values: ['Always', 'Never', 'OnRequest'] }, Credentials: { kids: { Domain: S(), Password: S(), Username: S() } } } } } };
const INTL: Record<string, Spec> = { InputLocale: { kind: 'keyboard' }, SystemLocale: { kind: 'locale' }, UILanguage: { kind: 'locale' }, UILanguageFallback: { kind: 'locale' }, UserLocale: { kind: 'locale' } };

/** Components, the passes each may appear in, and the settings MendKit's files use (named as in Microsoft's reference). */
export const SCHEMA: Record<string, { passes: string[]; kids: Record<string, Spec> }> = {
  'Microsoft-Windows-International-Core-WinPE': { passes: ['windowsPE'], kids: { SetupUILanguage: { kids: { UILanguage: { kind: 'locale' }, WillShowUI: { kind: 'string', values: ['Always', 'OnError', 'Never'] } } }, ...INTL } },
  'Microsoft-Windows-International-Core': { passes: ['specialize', 'oobeSystem'], kids: INTL },
  'Microsoft-Windows-Setup': {
    passes: ['windowsPE'],
    kids: {
      RunSynchronous: RUN_SYNC_PE,
      UserData: { kids: { AcceptEula: B, FullName: S(256), Organization: S(256), ProductKey: { kids: { Key: { kind: 'string', max: 29 }, WillShowUI: { kind: 'string', values: ['Always', 'OnError', 'Never'] } } } } },
    },
  },
  'Microsoft-Windows-Deployment': { passes: ['specialize', 'auditUser'], kids: { RunSynchronous: RUN_SYNC_DEPLOY } },
  'Microsoft-Windows-Shell-Setup': {
    passes: ['specialize', 'oobeSystem', 'auditSystem'],
    kids: {
      ComputerName: S(15),
      TimeZone: S(256),
      RegisteredOwner: S(256),
      RegisteredOrganization: S(256),
      AutoLogon: { kids: { Password: PASSWORD, Enabled: B, LogonCount: I, Username: S(256), Domain: S(256) } },
      FirstLogonCommands: { kids: { SynchronousCommand: { item: true, kids: { CommandLine: S(1024), Description: S(256, true), Order: I, RequiresUserInput: B } } } },
      OOBE: { kids: { HideEULAPage: B, HideLocalAccountScreen: B, HideOEMRegistrationScreen: B, HideOnlineAccountScreens: B, HideWirelessSetupInOOBE: B, NetworkLocation: { kind: 'string', values: ['Home', 'Work', 'Other'] }, ProtectYourPC: { kind: 'int', values: ['1', '2', '3'] } } },
      UserAccounts: { kids: { AdministratorPassword: PASSWORD, LocalAccounts: { kids: { LocalAccount: { item: true, kids: { Password: PASSWORD, Description: S(256, true), DisplayName: S(256), Group: S(256), Name: S(256) } } } } } },
    },
  },
};

/** Settings each component may hold only in some passes (Microsoft's "Valid Configuration Passes"). */
const ONLY_IN: Record<string, string[]> = {
  'Microsoft-Windows-Shell-Setup/ComputerName': ['specialize', 'offlineServicing'],
  'Microsoft-Windows-Shell-Setup/AutoLogon': ['oobeSystem', 'auditSystem', 'specialize'],
  'Microsoft-Windows-Shell-Setup/FirstLogonCommands': ['oobeSystem'],
  'Microsoft-Windows-Shell-Setup/OOBE': ['oobeSystem'],
  'Microsoft-Windows-Shell-Setup/UserAccounts': ['oobeSystem', 'auditSystem'],
};

/**
 * Checks an answer file against the elements Windows Setup expects: well-formed XML, the unattend namespace,
 * known passes, components with the right identity attributes in passes where they are valid, known settings
 * only, values of the right kind and length, list items marked wcm:action="add" with orders 1, 2, 3...
 * Also MendKit's own rule: nothing that chooses or wipes a disk. Returns the problems; empty means it passed.
 */
export function validateUnattend(xml: string): string[] {
  const out: string[] = [];
  let root: XNode;
  try {
    root = parseXml(xml);
  } catch (err) {
    return [(err as Error).message];
  }
  if (root.name !== 'unattend') out.push(`The root element is <${root.name}>, not <unattend>`);
  if (root.attrs.xmlns !== 'urn:schemas-microsoft-com:unattend') out.push('The unattend namespace (urn:schemas-microsoft-com:unattend) is missing');
  if (/wcm:action/.test(xml) && root.attrs['xmlns:wcm'] !== 'http://schemas.microsoft.com/WMIConfig/2002/State') out.push('wcm:action is used but the wcm namespace is not declared');
  if (/\$\$/.test(xml)) out.push('The file contains "$$", which Ventoy would read as one of its variables');
  const seenPasses = new Set<string>();
  for (const s of root.kids) {
    if (s.name !== 'settings') {
      out.push(`<${s.name}> is not allowed directly under <unattend>`);
      continue;
    }
    const pass = s.attrs.pass;
    if (!PASSES.includes(pass)) out.push(`Unknown pass "${pass}"`);
    if (seenPasses.has(pass)) out.push(`The ${pass} pass appears twice`);
    seenPasses.add(pass);
    const seenComp = new Set<string>();
    for (const c of s.kids) {
      if (c.name !== 'component') {
        out.push(`<${c.name}> is not allowed in a settings pass`);
        continue;
      }
      const name = c.attrs.name;
      const spec = SCHEMA[name];
      if (seenComp.has(name)) out.push(`${name} appears twice in ${pass}`);
      seenComp.add(name);
      if (!['amd64', 'x86', 'arm64'].includes(c.attrs.processorArchitecture)) out.push(`${name}: processorArchitecture must be amd64, x86 or arm64`);
      if (c.attrs.publicKeyToken !== '31bf3856ad364e35') out.push(`${name}: wrong publicKeyToken`);
      if (c.attrs.language !== 'neutral') out.push(`${name}: language must be "neutral"`);
      if (c.attrs.versionScope !== 'nonSxS') out.push(`${name}: versionScope must be "nonSxS"`);
      if (!spec) {
        out.push(`Unknown component ${name}`);
        continue;
      }
      if (!spec.passes.includes(pass)) out.push(`${name} is not valid in the ${pass} pass`);
      for (const k of c.kids) {
        const only = ONLY_IN[`${name}/${k.name}`];
        if (only && !only.includes(pass)) out.push(`${name}/${k.name} is not valid in the ${pass} pass`);
      }
      checkKids(c, spec.kids, `${pass}/${name}`, out);
    }
  }
  if (!seenPasses.has('windowsPE')) out.push('There is no windowsPE pass, so Setup would ask for the language and accept nothing automatically');
  if (/<DiskConfiguration\b|<WillWipeDisk\b|<InstallTo\b/.test(xml)) out.push('MendKit\'s answer files must never choose or wipe a disk (DiskConfiguration, WillWipeDisk, InstallTo)');
  return out;
}

function checkKids(node: XNode, allowed: Record<string, Spec>, where: string, out: string[]): void {
  const counts: Record<string, number> = {};
  const orders: Record<string, number[]> = {};
  for (const k of node.kids) {
    const spec = allowed[k.name];
    const at = `${where}/${k.name}`;
    if (!spec) {
      out.push(`${at} is not a setting Windows Setup knows here`);
      continue;
    }
    counts[k.name] = (counts[k.name] ?? 0) + 1;
    if (spec.item) {
      if (k.attrs['wcm:action'] !== 'add') out.push(`${at} needs wcm:action="add"`);
      const ord = k.kids.find((z) => z.name === 'Order');
      if (ord) (orders[k.name] ??= []).push(Number(ord.text));
      else if (spec.kids?.Order) out.push(`${at} has no Order`);
    } else if (counts[k.name] > 1) out.push(`${at} appears more than once`);
    if (spec.kids) {
      if (k.text) out.push(`${at} must hold settings, not text`);
      checkKids(k, spec.kids, at, out);
      continue;
    }
    if (k.kids.length) out.push(`${at} must hold a value, not other settings`);
    const v = k.text;
    if (!v && !spec.empty) out.push(`${at} is empty`);
    if (spec.max && v.length > spec.max) out.push(`${at} is ${v.length} characters; the most allowed is ${spec.max}`);
    if (spec.kind === 'bool' && !/^(true|false)$/.test(v)) out.push(`${at} must be true or false`);
    if (spec.kind === 'int' && !/^\d+$/.test(v)) out.push(`${at} must be a whole number`);
    if (spec.values && !spec.values.includes(v)) out.push(`${at} must be one of ${spec.values.join(', ')}`);
    if (spec.kind === 'locale' && !/^[a-z]{2,3}(-[A-Za-z]{2,4}){1,2}$/.test(v)) out.push(`${at} is not a language tag such as en-US`);
    if (spec.kind === 'keyboard' && !v.split(';').every((p) => /^([0-9a-fA-F]{4}:([0-9a-fA-F]{8}|\{[0-9A-Fa-f-]{36}\}\{[0-9A-Fa-f-]{36}\})|[a-z]{2,3}-[A-Za-z]{2,4})$/.test(p))) out.push(`${at} is not a keyboard such as 0409:00000409`);
    if (k.name === 'TimeZone' && !TIME_ZONES.some(([t]) => t === v)) out.push(`${at} "${v}" is not a Windows time zone name MendKit knows`);
  }
  for (const [name, list] of Object.entries(orders)) {
    const sorted = [...list].sort((a, b) => a - b);
    if (sorted.some((n, idx) => n !== idx + 1)) out.push(`${where}/${name}: Order values must be 1, 2, 3... with no gaps or repeats (found ${list.join(', ')})`);
  }
}

/** Every command an answer file will run, for the safety checks: [pass, command]. */
export function unattendCommands(xml: string): { pass: string; command: string }[] {
  const root = parseXml(xml);
  const out: { pass: string; command: string }[] = [];
  const walk = (n: XNode, pass: string) => {
    if (n.name === 'Path' || n.name === 'CommandLine') out.push({ pass, command: n.text });
    for (const k of n.kids) walk(k, pass);
  };
  for (const s of root.kids) walk(s, s.attrs.pass ?? '');
  return out;
}
