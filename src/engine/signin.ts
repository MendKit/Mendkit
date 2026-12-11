import { spawn } from 'child_process';
import { thisComputer } from './appsettings';
import { ActionStep } from './runner';
import { Platform } from './types';

/**
 * Sign-in help: only the ways an owner is meant to get back into their own computer. Microsoft and Apple account
 * recovery through their official pages; an administrator resetting a LOCAL account's password on the same
 * computer; a password reset disk for the current local account; and a second administrator account as a safety
 * net. Nothing here bypasses sign-in, reads or cracks a password, or works from boot media.
 *
 * Before a reset (or adding an administrator) the technician records the owner's confirmation: who they are and
 * how ownership was checked. The main process refuses without one. Passwords are never logged, stored, put in a
 * command line or an environment variable: they reach the system's own tool through its standard input.
 */

export type AccountSource = 'local' | 'microsoft' | 'work' | 'domain' | 'unknown';

export interface LocalAccount {
  /** SID on Windows, user name on a Mac or Linux. */
  id: string;
  name: string;
  full: string;
  enabled: boolean;
  admin: boolean;
  source: AccountSource;
  current: boolean;
  builtin: boolean;
  lastLogon: string;
  /** Windows: the profile folder, to count what a reset would make unreadable. */
  profile?: string;
  uid?: number;
}

/** Windows: local accounts, the administrators, the current account and each profile folder. Read-only. */
export const WIN_ACCOUNTS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' | ForEach-Object { [string]$_.SID })
if (-not $admins.Count) {
  # Get-LocalGroupMember stops at a member it cannot name (an old domain or cloud account): read the group directly.
  $g = (New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')).Translate([Security.Principal.NTAccount]).Value.Split('\')[-1]
  $admins = @(([ADSI]"WinNT://./$g,group").psbase.Invoke('Members') | ForEach-Object { $b = $_.GetType().InvokeMember('objectSid', 'GetProperty', $null, $_, $null); (New-Object Security.Principal.SecurityIdentifier($b, 0)).Value })
}
$users = @(Get-LocalUser | ForEach-Object {
  $sid = [string]$_.SID
  $prof = [string](Get-ItemProperty -LiteralPath ('HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\' + $sid)).ProfileImagePath
  @{ id = $sid; name = [string]$_.Name; full = [string]$_.FullName; enabled = [bool]$_.Enabled; source = [string]$_.PrincipalSource; admin = ($admins -contains $sid); current = ($sid -eq $me); lastLogon = $(if ($_.LastLogon) { $_.LastLogon.ToUniversalTime().ToString('o') } else { '' }); profile = $prof }
})
@{ users = $users; me = $me; module = [bool](Get-Command Set-LocalUser) } | ConvertTo-Json -Depth 4 -Compress
`;

/** Windows' own accounts that are never offered: Guest, DefaultAccount, WDAGUtilityAccount (RIDs 501, 503, 504). */
const WIN_HIDDEN_RID = /-(501|503|504)$/;

export function winAccountsFrom(raw: any): LocalAccount[] {
  const list = Array.isArray(raw?.users) ? raw.users : raw?.users ? [raw.users] : [];
  const src = (s: string): AccountSource => (/^local$/i.test(s) ? 'local' : /microsoft/i.test(s) ? 'microsoft' : /azure/i.test(s) ? 'work' : /active ?directory/i.test(s) ? 'domain' : /^\s*$/.test(s) ? 'local' : 'unknown');
  return list
    .map((u: any) => ({ id: String(u.id ?? ''), name: String(u.name ?? ''), full: String(u.full ?? ''), enabled: !!u.enabled, admin: !!u.admin, source: src(String(u.source ?? '')), current: !!u.current, builtin: /-500$/.test(String(u.id ?? '')), lastLogon: String(u.lastLogon ?? ''), profile: String(u.profile ?? '') || undefined }))
    .filter((u: LocalAccount) => /^S-1-5-21-[\d-]+$/.test(u.id) && !WIN_HIDDEN_RID.test(u.id) && u.name);
}

/** macOS: `dscl . -list /Users UniqueID` and the admin group's members. Accounts from 501 up are people. */
export function macAccountsFrom(list: string, adminGroup: string, me: string, names: Record<string, string> = {}): LocalAccount[] {
  const admins = new Set((/GroupMembership:\s*(.*)/.exec(adminGroup)?.[1] ?? '').split(/\s+/).filter(Boolean));
  return list
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length === 2 && Number(f[1]) >= 501 && Number(f[1]) < 1000 && !f[0].startsWith('_'))
    .map(([name, uid]) => ({ id: name, name, full: names[name] ?? '', enabled: true, admin: admins.has(name), source: 'local' as const, current: name === me, builtin: false, lastLogon: '', uid: Number(uid) }));
}

/** Linux: /etc/passwd people (UID_MIN up, a login shell) and the members of sudo, wheel or admin. */
export function linuxAccountsFrom(passwd: string, group: string, me: string, uidMin = 1000): LocalAccount[] {
  const adminGroups = group
    .split('\n')
    .map((l) => l.split(':'))
    .filter((f) => ['sudo', 'wheel', 'admin'].includes(f[0]));
  const members = new Set(adminGroups.flatMap((f) => (f[3] ?? '').split(',').map((x) => x.trim()).filter(Boolean)));
  const gids = new Set(adminGroups.map((f) => f[2]));
  return passwd
    .split('\n')
    .map((l) => l.split(':'))
    .filter((f) => f.length >= 7 && Number(f[2]) >= uidMin && Number(f[2]) < 60000 && !/(nologin|false)$/.test(f[6]))
    .map((f) => ({ id: f[0], name: f[0], full: (f[4] ?? '').split(',')[0], enabled: true, admin: members.has(f[0]) || gids.has(f[3]), source: 'local' as const, current: f[0] === me, builtin: false, lastLogon: '', uid: Number(f[2]) }));
}

// ---------------------------------------------------------------------------------------------------------
// The owner's confirmation
// ---------------------------------------------------------------------------------------------------------

export const OWNERSHIP_CHECKS = [
  { id: 'photo-id', label: 'Photo ID matched to the name on the job and the computer\'s receipt or invoice' },
  { id: 'proof-of-purchase', label: 'Proof of purchase (receipt, invoice or order confirmation) for this computer' },
  { id: 'known-customer', label: 'Known customer, with the computer on file from an earlier job' },
  { id: 'account-holder', label: 'The account holder is present and asked for the reset (their own account)' },
  { id: 'business-records', label: 'Business or school computer: written request from its owner or IT department' },
  { id: 'other', label: 'Other (describe)' },
] as const;

export interface Authorisation {
  id: string;
  when: string;
  owner: string;
  check: string;
  detail: string;
  technician: string;
  /** The account the confirmation is for (SID or user name), and what may be done. */
  account: string;
  accountName: string;
  action: 'reset' | 'add-admin';
  checkin?: string;
  /** The computer it was recorded on: a confirmation never travels to another computer on a USB stick. */
  computer?: string;
}

/** How long a recorded confirmation stays valid for a reset: the same visit, not next week. */
export const AUTH_HOURS = 12;

/** Plain reasons a confirmation is not good enough. Empty when it is. */
export function authorisationProblems(a: Partial<Authorisation> | null | undefined): string[] {
  const out: string[] = [];
  if (!a) return ['Record the owner\'s confirmation first: who they are and how you checked the computer is theirs.'];
  if (!a.owner || String(a.owner).trim().length < 3) out.push('Type the owner\'s full name.');
  if (!OWNERSHIP_CHECKS.some((c) => c.id === a.check)) out.push('Choose how ownership was checked.');
  if (a.check === 'other' && String(a.detail ?? '').trim().length < 10) out.push('Describe how ownership was checked.');
  if (!a.account) out.push('Choose the account first.');
  if (/pass(word)?\s*[:=]|\bpw\s*[:=]/i.test(`${a.owner} ${a.detail} ${a.technician}`)) out.push('Do not type a password into the confirmation: it is kept in the job record.');
  return out;
}

export interface RefusalContext {
  platform: Platform;
  elevated: boolean;
  /** Linux: pkexec is there to ask for the administrator password. */
  canAsk: boolean;
  auth: Authorisation | null;
  now: Date;
  /** This computer (thisComputer()): a confirmation recorded on another one is refused. */
  computer?: string;
}

/**
 * Why MendKit will not reset this account's password here. Null when it may (after the screen's question).
 * The rules: a recorded, recent confirmation from the owner for this very account; never the account MendKit runs
 * in; only local accounts (Microsoft, work, school and domain accounts are reset by their provider); not
 * Windows' own hidden accounts; and the rights to do it.
 */
export function resetRefusal(acc: LocalAccount, c: RefusalContext): string | null {
  const auth = c.auth;
  if (!auth || authorisationProblems(auth).length) return 'Record the owner\'s confirmation for this account first: who they are and how you checked the computer is theirs.';
  if (c.computer && auth.computer !== c.computer) return 'The recorded confirmation was made on another computer (MendKit from a USB stick keeps its records with it). Record one on this computer.';
  if (auth.account !== acc.id || auth.action !== 'reset') return 'The recorded confirmation is for another account or another job. Record one for this account.';
  if (c.now.getTime() - new Date(auth.when).getTime() > AUTH_HOURS * 3600 * 1000 || new Date(auth.when).getTime() > c.now.getTime() + 60000) return `The recorded confirmation is more than ${AUTH_HOURS} hours old. Check with the owner again and record it again.`;
  if (acc.current) return `${acc.name} is the account MendKit is running in. MendKit does not reset its own account's password: to change it, ${c.platform === 'win32' ? 'press Ctrl+Alt+Delete and choose Change a password' : c.platform === 'darwin' ? 'open System Settings, Users & Groups' : 'run passwd in Terminal'}.`;
  if (acc.source === 'microsoft') return `${acc.name} signs in with a Microsoft account, so its password belongs to Microsoft, not this computer. Reset it at account.live.com/password/reset (see "Recover a Microsoft account").`;
  if (acc.source === 'work' || acc.source === 'domain') return `${acc.name} is a work or school account. Its organisation's IT department resets it.`;
  if (acc.source !== 'local') return `Windows did not say where ${acc.name} signs in, so MendKit leaves it alone.`;
  if (!acc.enabled) return `${acc.name} is turned off. Turn it on first in Computer Management, Local Users and Groups, if the owner wants to use it.`;
  if (c.platform === 'darwin') return 'On a Mac, an administrator resets another account in System Settings, Users & Groups: MendKit opens it and shows the steps.';
  if (c.platform === 'win32' && !c.elevated) return 'Resetting another account\'s password needs administrator rights. Restart MendKit as administrator (Dashboard), from an administrator account.';
  if (c.platform === 'linux' && !c.elevated && !c.canAsk) return 'Resetting a password needs the administrator password, and this computer has no way for MendKit to ask for it (pkexec). Run "sudo passwd <name>" in Terminal instead.';
  return null;
}

/** What a technician must type twice before a reset: something, the same both times, and not the account name. */
export function newPasswordProblem(pw: unknown, again: unknown, accountName: string): string | null {
  if (typeof pw !== 'string' || !pw.length) return 'Type the new password.';
  if (pw !== again) return 'The two passwords are not the same. Type them again.';
  if (pw.length > 127) return 'Use a shorter password (up to 127 characters).';
  if (/[\r\n\u0000]/.test(pw)) return 'The password cannot contain a line break.';
  if (pw.toLowerCase() === accountName.toLowerCase()) return 'Do not use the account name as its password.';
  return null;
}

/** Rules for the name of a new account (Windows allows up to 20 characters and none of " / \ [ ] : ; | = , + * ? < > @). */
export function newAccountNameProblem(name: unknown, platform: Platform, existing: string[]): string | null {
  const n = String(name ?? '');
  if (platform === 'linux' ? !/^[a-z_][a-z0-9_-]{0,30}$/.test(n) : !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,19}$/.test(n) || /\.$/.test(n)) return platform === 'linux' ? 'Use lower-case letters, numbers, - and _ (starting with a letter), up to 31 characters.' : 'Use letters, numbers, spaces, dots, - and _ (up to 20 characters, not ending in a dot).';
  if (existing.some((e) => e.toLowerCase() === n.toLowerCase())) return `There is already an account called ${n}.`;
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// The steps (password through standard input only)
// ---------------------------------------------------------------------------------------------------------

/** Runs a program with text on its standard input; nothing of the input is written to the log. */
export type StdinRunner = (exec: string, args: string[], input: string) => Promise<{ code: number | null; out: string }>;

export const stdinRunner: StdinRunner = (exec, args, input) =>
  new Promise((resolve) => {
    let out = '';
    let child;
    // Windows PowerShell gets its own module path: one inherited from PowerShell 7 makes its built-in modules fail to load.
    const env = /(^|[\\/])powershell(\.exe)?$/i.test(exec) ? Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH')) : process.env;
    try {
      child = spawn(exec, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    } catch (e) {
      return resolve({ code: null, out: (e as Error).message });
    }
    child.stdout.on('data', (b: Buffer) => (out += b.toString('utf8')));
    child.stderr.on('data', (b: Buffer) => (out += b.toString('utf8')));
    child.on('error', (e) => resolve({ code: null, out: `${out}${e.message}` }));
    child.on('close', (code) => resolve({ code, out }));
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });

const ps = (script: string) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; ${script}`];
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * The password as a SecureString built in the script itself, not with ConvertTo-SecureString: a Windows PowerShell
 * started from PowerShell 7 inherits its module path and cannot load that command's module.
 */
const MK_SECURE = 'function MkSecure($t) { $s = New-Object Security.SecureString; foreach ($ch in $t.ToCharArray()) { $s.AppendChar($ch) }; $s.MakeReadOnly(); $s }; ';

/** Windows: reads the new password from the first line of standard input, finds the account by SID, sets it. */
export const WIN_RESET_SCRIPT = (sid: string) =>
  `${MK_SECURE}$pw = [Console]::In.ReadLine(); $sid = ${psq(sid)}; $u = Get-LocalUser -SID $sid -ErrorAction SilentlyContinue; if (-not $u -and (Get-Command Get-LocalUser -ErrorAction SilentlyContinue)) { 'NO_SUCH_ACCOUNT'; exit 4 }; if ($u -and [string]$u.PrincipalSource -notin @('Local', '')) { 'NOT_LOCAL'; exit 5 }; try { if (Get-Command Set-LocalUser -ErrorAction SilentlyContinue) { Set-LocalUser -SID $sid -Password (MkSecure $pw) -ErrorAction Stop } else { $n = (New-Object Security.Principal.SecurityIdentifier($sid)).Translate([Security.Principal.NTAccount]).Value.Split('\\')[-1]; ([ADSI]('WinNT://./' + $n + ',user')).SetPassword($pw) }; 'PASSWORD_RESET' } catch { $m = $_.Exception.Message; if ($m -match 'policy|complexity|requirements|length') { 'POLICY' } else { 'FAILED: ' + $m }; exit 1 } finally { $pw = $null }`;

/** Linux: chpasswd reads "name:password" from standard input, as root (pkexec asks for the password, or MendKit is root). */
export function linuxResetCommand(name: string, elevated: boolean, asRoot: string[] = ['pkexec']): string[] {
  if (!/^[a-z_][a-z0-9_.-]*\$?$/i.test(name)) throw new Error('Not a Linux user name');
  return elevated ? ['chpasswd'] : [...asRoot, 'chpasswd'];
}

const RESET_NOTES = [
  { pattern: 'POLICY', level: 'problem' as const, message: 'Windows refused the password because it does not meet this computer\'s password rules (often a minimum length, or letters and numbers mixed). Choose a longer one and try again.' },
  { pattern: 'NOT_LOCAL', level: 'problem' as const, message: 'This account signs in with a Microsoft, work or school account, so its password cannot be reset on this computer. Use the account\'s own recovery page.' },
  { pattern: 'NO_SUCH_ACCOUNT|does not exist|unknown user', level: 'problem' as const, message: 'The account was not found. It may have been renamed or removed since the list was read: read the accounts again.' },
  { pattern: 'Not authorized|dismissed|Request dismissed|Error executing command as another user', level: 'skipped' as const, message: 'The administrator password was not given, so nothing was changed.' },
];

/** The step that resets one account's password. `run` is the standard-input runner (a stand-in in the tests). */
export function resetStep(platform: Platform, acc: LocalAccount, password: string, o: { elevated: boolean; run?: StdinRunner; asRoot?: string[] } = { elevated: false }): ActionStep {
  const run = o.run ?? stdinRunner;
  return {
    id: 'signin-reset',
    name: `Reset the password of ${acc.name}`,
    admin: platform === 'win32',
    ok: `${acc.name}'s password was reset. Give the new password to the owner only, and ask them to change it after signing in.`,
    problem: `${acc.name}'s password could not be reset. The log says why.`,
    notes: RESET_NOTES,
    action: async (write) => {
      if (platform === 'darwin') return { ok: false, note: 'On a Mac, reset it in System Settings, Users & Groups.' };
      const cmd = platform === 'win32' ? ['powershell.exe', ...ps(WIN_RESET_SCRIPT(acc.id))] : linuxResetCommand(acc.name, o.elevated, o.asRoot);
      write(`Resetting the password of ${acc.name}. The new password is passed to ${platform === 'win32' ? 'Windows' : 'chpasswd'} directly and is not written anywhere.\n`);
      const r = await run(cmd[0], cmd.slice(1), platform === 'win32' ? `${password}\n` : `${acc.name}:${password}\n`);
      // The tool's own output never holds the password, but say nothing of it if it somehow did.
      write(`${r.out.split(password).join('********')}\n`);
      if (platform === 'linux' && r.code === 0) write('PASSWORD_RESET\n');
      return r.code === 0 ? { ok: true } : { ok: false, note: r.code === null ? 'The reset could not start.' : `Exit code ${r.code}` };
    },
  };
}

/** Windows: a new local account in the Administrators group (by SID, whatever the group is called in this language). */
export const WIN_ADD_ADMIN_SCRIPT = (name: string, full: string) =>
  `${MK_SECURE}$pw = [Console]::In.ReadLine(); $n = ${psq(name)}; if (Get-LocalUser -Name $n -ErrorAction SilentlyContinue) { 'ACCOUNT_EXISTS'; exit 4 }; try { $u = New-LocalUser -Name $n -FullName ${psq(full)} -Description 'Safety-net administrator added by MendKit' -Password (MkSecure $pw) -PasswordNeverExpires -ErrorAction Stop; Add-LocalGroupMember -SID 'S-1-5-32-544' -Member $u.SID -ErrorAction Stop; 'ADMIN_ADDED ' + $u.SID.Value } catch { $m = $_.Exception.Message; if ($m -match 'policy|complexity|requirements|length') { 'POLICY' } else { 'FAILED: ' + $m }; if ($u) { Remove-LocalUser -SID $u.SID -ErrorAction SilentlyContinue }; exit 1 } finally { $pw = $null }`;

/** Linux: a new account in sudo (or wheel), its password through standard input to chpasswd. Home folder made. */
export function linuxAddAdminScript(name: string, full: string, group: 'sudo' | 'wheel'): string {
  if (!/^[a-z_][a-z0-9_-]{0,30}$/.test(name)) throw new Error('Not a Linux user name');
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return `IFS= read -r pw; getent passwd ${q(name)} >/dev/null && { echo ACCOUNT_EXISTS; exit 4; }; useradd -m -s /bin/bash -c ${q(full.replace(/[:,\n]/g, ' ').slice(0, 60) || 'Safety-net administrator')} -G ${group} ${q(name)} || exit 1; printf '%s:%s\\n' ${q(name)} "$pw" | chpasswd || { userdel ${q(name)}; exit 1; }; echo "ADMIN_ADDED $(id -u ${q(name)})"`;
}

export interface AddedAdmin {
  id: string;
  when: string;
  platform: Platform;
  name: string;
  /** SID on Windows, UID on Linux, as the system reported when the account was made. */
  key: string;
  /** The computer it was made on: a Linux UID repeats on other computers. */
  computer?: string;
}

/** The record MendKit keeps of an administrator it added, from what the step printed. */
export function addedAdminRecord(platform: Platform, name: string, out: string, now = new Date()): AddedAdmin | null {
  const key = /ADMIN_ADDED (S-1-5-21-[\d-]+|\d+)/.exec(out)?.[1];
  return key ? { id: now.toISOString().replace(/[:.]/g, '-'), when: now.toISOString(), platform, name, key, computer: thisComputer() } : null;
}

/** The record is one MendKit's own step could have written (it lives in the user's folder; the undo runs as administrator). */
export function addedAdminProblems(r: AddedAdmin, platform: Platform): string[] {
  if (!r || r.platform !== platform) return ['it was made on another kind of computer'];
  if (r.computer && r.computer !== thisComputer()) return ['it was made on another computer (MendKit from a USB stick keeps its records with it)'];
  if (platform === 'win32' ? !/^S-1-5-21-[\d-]+-\d{4,}$/.test(r.key) : !/^\d{3,6}$/.test(r.key) || Number(r.key) < 1000) return ['its account number is not one MendKit would record'];
  if (platform === 'win32' ? !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,19}$/.test(r.name) : !/^[a-z_][a-z0-9_-]{0,30}$/.test(r.name)) return ['its account name is not valid'];
  return [];
}

/** Removes an administrator MendKit added, only while its name and number still match. Its home folder is kept. */
export function removeAddedAdminCommand(r: AddedAdmin): string[] {
  if (r.platform === 'win32') return ['powershell.exe', ...ps(`$u = Get-LocalUser -SID ${psq(r.key)} -ErrorAction SilentlyContinue; if (-not $u -or $u.Name -ne ${psq(r.name)}) { 'NOT_AS_MENDKIT_LEFT_IT'; exit 3 }; Remove-LocalUser -SID ${psq(r.key)} -ErrorAction Stop; 'ADMIN_REMOVED'`)];
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return ['sh', '-c', `[ "$(id -u ${q(r.name)} 2>/dev/null)" = ${q(r.key)} ] || { echo NOT_AS_MENDKIT_LEFT_IT; exit 3; }; userdel ${q(r.name)} && echo ADMIN_REMOVED`];
}

// ---------------------------------------------------------------------------------------------------------
// Recovery help: official pages and what the provider asks for
// ---------------------------------------------------------------------------------------------------------

export const RECOVERY_PAGES: Record<string, { url: string; label: string }> = {
  'ms-reset': { url: 'https://account.live.com/password/reset', label: 'Microsoft: reset your password' },
  'ms-recover': { url: 'https://account.live.com/acsr', label: 'Microsoft: account recovery form' },
  'ms-help': { url: 'https://support.microsoft.com/help/17875', label: 'Microsoft: help with the recovery form' },
  'ms-security': { url: 'https://account.microsoft.com/security', label: 'Microsoft: account security settings' },
  'apple-iforgot': { url: 'https://iforgot.apple.com', label: 'Apple: reset your Apple Account password' },
  'apple-recovery': { url: 'https://support.apple.com/en-us/HT204921', label: 'Apple: account recovery when you cannot reset your password' },
};

export interface RecoveryGuide {
  id: string;
  title: string;
  steps: string[];
  proof: string[];
  pages: string[];
}

export const RECOVERY_GUIDES: RecoveryGuide[] = [
  {
    id: 'microsoft',
    title: 'Recover a Microsoft account',
    steps: [
      'On the owner\'s phone or another computer, open Microsoft\'s reset page (button below) and type the account\'s email address or phone number.',
      'Microsoft sends a security code to the backup email or phone on the account. Type the code, then choose a new password.',
      'Sign in on this computer with the new password. If Windows still shows the old one, connect it to the internet first: it checks the new password online.',
      'If no backup email or phone is reachable, use the account recovery form (button below) on a device and network the owner has used before, such as their phone at home.',
      'Microsoft replies within 24 hours to a contact email the owner can read now (any working address, even a new free one). If the form is turned down, it can be filled in again, up to two times a day.',
    ],
    proof: [
      'A working contact email that is not the account being recovered.',
      'As many passwords used on the account as the owner remembers, including old ones.',
      'Details of Microsoft services used with it: Outlook.com contacts and recent email subjects, Skype names, Xbox console IDs and purchases, and payment details used with Microsoft.',
      'If two-step verification is on and every second method is lost, Microsoft cannot help: support cannot reset it.',
    ],
    pages: ['ms-reset', 'ms-recover', 'ms-help'],
  },
  {
    id: 'apple',
    title: 'Recover an Apple Account',
    steps: [
      'On the owner\'s iPhone, iPad or another Mac signed in with the same Apple Account: Settings, their name, Sign-In & Security, Change Password. The device\'s passcode is enough.',
      'Otherwise open iforgot.apple.com (button below) and type the Apple Account email or phone number, then follow the steps for the trusted phone number.',
      'If there is not enough information to reset it, Apple starts account recovery: a waiting period of days, after which Apple contacts the owner on the number they gave. Using the account meanwhile can cancel it.',
      'On this Mac: at the sign-in window, after three wrong tries, the Mac can offer to reset the password with the Apple Account or the FileVault recovery key.',
    ],
    proof: ['The Apple Account email or phone number.', 'Access to a trusted phone number or a trusted Apple device.', 'For account recovery: patience; Apple does not shorten the waiting period, and support cannot either.'],
    pages: ['apple-iforgot', 'apple-recovery'],
  },
];

/** What a reset makes unreadable, by system: always shown in the question before a reset. */
export const RESET_WARNINGS: Record<Platform, string[]> = {
  win32: [
    'Files the account encrypted with EFS (shown with a padlock) become unreadable for good, unless a recovery agent or a backup of its certificate exists.',
    'Passwords saved in Credential Manager, and in Edge and Chrome when they are not synced to an account, become unreadable.',
    'Personal certificates with private keys (some banking, email signing and work VPN certificates) stop working.',
    'The Windows Hello PIN, fingerprint and face sign-in have to be set up again.',
  ],
  darwin: ['The login keychain keeps the old password: after signing in, macOS asks to update it, which needs the old password, or to create a new keychain (saved passwords in the old one are kept but locked).'],
  linux: ['The keyring (GNOME Keyring or KWallet) keeps the old password: saved Wi-Fi, browser and app passwords stay locked until it is unlocked with the old password or reset (Linux pack: Keyring).', 'Files in an encrypted home folder (eCryptfs) may not open with the new password.'],
};

/** Windows: counts (never contents) of what a reset would lock away in a profile, for the question. */
export const WIN_LOSS_SCRIPT = (profile: string) =>
  `$p = ${psq(profile)}; $n = { param($d) @(Get-ChildItem -LiteralPath (Join-Path $p $d) -File -Force -ErrorAction SilentlyContinue).Count }; @{ credentials = (& $n 'AppData\\Local\\Microsoft\\Credentials') + (& $n 'AppData\\Roaming\\Microsoft\\Credentials'); certificates = (& $n 'AppData\\Roaming\\Microsoft\\SystemCertificates\\My\\Certificates'); edge = (Test-Path -LiteralPath (Join-Path $p 'AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Login Data')); chrome = (Test-Path -LiteralPath (Join-Path $p 'AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data')) } | ConvertTo-Json -Compress`;

export function lossLines(r: any): string[] {
  const out: string[] = [];
  if (Number(r?.credentials) > 0) out.push(`${r.credentials} saved sign-in${Number(r.credentials) === 1 ? '' : 's'} in Credential Manager`);
  if (Number(r?.certificates) > 0) out.push(`${r.certificates} personal certificate${Number(r.certificates) === 1 ? '' : 's'}`);
  if (r?.edge) out.push('an Edge profile that may hold saved passwords');
  if (r?.chrome) out.push('a Chrome profile that may hold saved passwords');
  return out;
}
