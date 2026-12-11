import * as fs from 'fs';
import * as path from 'path';
import { CommandDef, Platform, RecipeDef, SafetyDef } from './types';

/**
 * The safety rules every MendKit action is held to. The catalog loader refuses a command that breaks them,
 * and the smoke test runs the same checks over every platform's files, so a risky command cannot ship
 * without a warning, a way back and a confirmation.
 */

const LEVELS = ['read', 'routine', 'change', 'remove'];

/** True for commands that alter settings or delete something: these are confirmed before a single run. */
export function isRisky(def: { safety?: SafetyDef }): boolean {
  return def.safety?.level === 'change' || def.safety?.level === 'remove';
}

/**
 * A PowerShell function, MkDel, that deletes one item from Get-ChildItem without ever following a link: a
 * junction or symbolic link is removed as a link (RemoveDirectory or DeleteFile) and its target is left alone,
 * and a folder is emptied one level at a time the same way, then removed. Windows PowerShell 5.1's
 * Remove-Item -Recurse is not used for folders others can write to (temp folders, error reports), where a
 * planted junction could otherwise point an elevated clean-up at the customer's files or Windows itself. (.NET
 * Framework's recursive Directory.Delete is not used either: it treats every junction as a volume mount point
 * and fails on it.) Returns true when the item was deleted.
 */
export const PS_DELETE_NO_LINKS =
  "function MkDel($i) { try { if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { if ($i.PSIsContainer) { [IO.Directory]::Delete($i.FullName) } else { [IO.File]::Delete($i.FullName) } } elseif ($i.PSIsContainer) { foreach ($c in @(Get-ChildItem -LiteralPath $i.FullName -Force -ErrorAction Stop)) { [void](MkDel $c) }; [IO.Directory]::Delete($i.FullName) } else { Remove-Item -LiteralPath $i.FullName -Force -ErrorAction Stop }; $true } catch { $false } }";

/** The command that saves a way back on each system, run before risky steps. */
export const SAFETY_NET: Record<Platform, string> = { win32: 'restore-point', darwin: 'snapshot', linux: 'snapshot' };

/** True when a risky command should have a restore point or snapshot saved before it. */
export function wantsNet(def: { safety?: SafetyDef }): boolean {
  return isRisky(def) && !def.safety?.backup && !def.safety?.noNet;
}

/** Problems with one command's safety block, in plain words. Empty when it is fine. */
export function safetyProblems(c: CommandDef): string[] {
  const out: string[] = [];
  const s = c.safety;
  if (!s || !LEVELS.includes(s.level)) return [`"${c.id}" does not say what it does to the computer (safety.level)`];
  if (isRisky(c)) {
    if (!s.warn || s.warn.length < 20) out.push(`"${c.id}" changes the computer but has no plain-language warning (safety.warn)`);
    if (!s.undo || s.undo.length < 10) out.push(`"${c.id}" changes the computer but does not say how to undo it (safety.undo)`);
  } else if (s.warn || s.undo || s.backup || s.noNet) out.push(`"${c.id}" is marked ${s.level} but carries a warning; mark it change or remove`);
  for (const t of [s.warn, s.undo, s.backup, s.noNet]) if (t && /!/.test(t)) out.push(`"${c.id}" safety text must not use exclamation marks`);
  return out;
}

/**
 * Command text that looks like it changes the computer. A command marked "read" must not match, so a
 * command cannot be passed off as harmless.
 */
const MUTATES =
  /\b(Set-(ItemProperty|Service|NetFirewallProfile|SmbServerConfiguration|MpPreference)|Remove-Item(Property)?|\[IO\.(Directory|File)\]::Delete|Rename-Item|Move-Item|New-ItemProperty|(Stop|Restart|Start)-Service|(Enable|Disable)-(PnpDevice|LocalUser|NetFirewallRule|WindowsOptionalFeature|ComputerRestore)|Clear-RecycleBin|Checkpoint-Computer|reg(\.exe)? (add|delete|import)|netsh(\.exe)? .*\breset\b|sc(\.exe)? (config|delete)|schtasks(\.exe)? \/(Change|Delete|Create)|rm -|mv |cp -n|sed -i|chmod |chown |setfacl|killall|pkill|kill |systemctl( --user)? (restart|enable|disable|stop|start)|(apt-get|dnf|zypper|pacman|brew|flatpak|snap|winget(\.exe)?)\b[^|;&]*\b(install|remove|uninstall|autoremove|upgrade --all|full-upgrade|-S\b|-Syu|-R\b|refresh$|set )|nvram |pmset -[abc] |pmset restoredefaults|defaults write|tccutil reset|launchctl (kickstart|bootout)|mdutil -E|ufw (allow|default|--force|enable|disable)|tmutil (localsnapshot|thinlocalsnapshots|delete)|timeshift --(create|delete|restore)|diskutil (resetUserPermissions|erase|secureErase|repairVolume)|fwupdmgr update|update-grub|grub2?-mkconfig|update-initramfs|softwareupdate (-i|--install|--fetch))/;

export function looksMutating(c: CommandDef): boolean {
  return MUTATES.test([c.exec, ...c.args].join(' '));
}

/** Command text that can destroy data or programs. Each use must be on the allowlist with a reason. */
export const DANGEROUS: { id: string; pattern: RegExp }[] = [
  // An update that is allowed to remove packages to get its way counts as uninstalling (apt full-upgrade, dnf --allowerasing).
  { id: 'uninstall', pattern: /\buninstall\b|\bautoremove\b|\b(apt-get|apt|dnf|zypper)\b[^|;&]*\b(remove|purge)\b|\bpacman\b[^|;&]* -R|\bsnap remove\b|msiexec[^|;&]*\/x|\b(full|dist)-upgrade\b|--allowerasing|\bdistro-sync\b|Remove-Appx(Provisioned)?Package/i },
  { id: 'format', pattern: /\b(format (fs=|[a-z]:)|Format-Volume|diskpart|select disk|mkfs|wipefs|Clear-Disk|Initialize-Disk|diskutil (erase|secureErase|partitionDisk)|shred |dd if=|cipher(\.exe)? \/w|sdelete)/i },
  { id: 'delete-recursive', pattern: /\brm\s+-[a-z]*r|Remove-Item[^|;]*-Recurse|\[IO\.Directory\]::Delete\([^)]*\$true|\bMkDel \$|\|\s*Remove-Item|\brd\s+\/s|\brmdir\s+\/s|del\s+\/[sq]|Clear-RecycleBin|Delete-DeliveryOptimizationCache|docker system prune|timeshift --delete|tmutil (thinlocalsnapshots|delete)|journalctl --vacuum/i },
  // .NET's DeleteValue and DeleteSubKeyTree, and removing scheduled tasks and firewall rules, count too (Programs' undo of a copied program).
  { id: 'registry-delete', pattern: /reg(\.exe)? delete|Remove-ItemProperty|Remove-Item[^|;]*HK(LM|CU)|\.DeleteSubKeyTree\(|\.DeleteValue\(|Unregister-ScheduledTask|Remove-NetFirewallRule/i },
  { id: 'ownership', pattern: /\btakeown\b|\bicacls\b[^|;]*\/(grant|reset|setowner|deny)|chmod -R|chown -R|setfacl -R|diskutil (disableOwnership|resetUserPermissions)/i },
  { id: 'boot', pattern: /\bbcdedit\b|\bmbr2gpt\b[^|;]*\/convert|grub2?-install|\bnvram\b|efibootmgr -[bB]/i },
];

/** Extra things looked for in MendKit's own source code, where a program and its arguments are written apart. */
export const SOURCE_DANGEROUS: { id: string; pattern: RegExp }[] = [
  ...DANGEROUS,
  { id: 'fs-delete', pattern: /\brmSync\(|promises\.rm\(|rmdirSync\(|unlinkSync\(|\.unlink\(|\.rmdir\(/ },
  { id: 'erase-tool', pattern: /'(shred|cipher\.exe|diskpart\.exe|wipefs|sgdisk|parted|dd)'|secureErase|eraseDisk|e2fsck|xfs_repair|repairVolume|systemreset|manage-bde|shredPaths\(|wipeFreeSpace\(/ },
];

/** One line per file and kind of dangerous code MendKit's own source may hold, with the reason it is safe. */
export interface SourceAllow {
  file: string;
  kind: string;
  /** How many lines of this kind the file holds. A new one fails the test until it is reviewed and counted here. */
  lines: number;
  reason: string;
}

/** Counts the lines of each dangerous kind in every source file under the given folders. Comment lines are skipped. */
export function scanSources(root: string, dirs: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const dir of dirs) {
    for (const f of fs.readdirSync(path.join(root, dir)).sort()) {
      if (dir === 'src/engine' && f === 'safety.ts') continue;
      if (!/\.(ts|ps1|sh)$/.test(f)) continue;
      for (const line of fs.readFileSync(path.join(root, dir, f), 'utf8').split('\n')) {
        if (/^\s*(\/\/|\*|\/\*|#)/.test(line)) continue;
        for (const k of SOURCE_DANGEROUS) if (k.pattern.test(line)) out.set(`${dir}/${f} :: ${k.id}`, (out.get(`${dir}/${f} :: ${k.id}`) ?? 0) + 1);
      }
    }
  }
  return out;
}

export function sourceProblems(root: string, dirs: string[], allow: SourceAllow[]): string[] {
  const found = scanSources(root, dirs);
  const out: string[] = [];
  const listed = new Map(allow.map((a) => [`${a.file} :: ${a.kind}`, a]));
  for (const [key, n] of found) {
    const a = listed.get(key);
    if (!a) out.push(`${key}: ${n} line(s) of dangerous code not on the safety allowlist`);
    else if (a.lines !== n) out.push(`${key}: the safety allowlist counts ${a.lines} line(s) but there are ${n}. Review the change and update the count and reason`);
  }
  for (const key of listed.keys()) if (!found.has(key)) out.push(`${key}: on the safety allowlist but no longer in the code; remove the entry`);
  for (const a of allow) if (!a.reason || a.reason.length < 20) out.push(`${a.file} :: ${a.kind}: the allowlist entry needs a reason`);
  return out;
}

export interface AllowEntry {
  /** Command id, or a prefix ending in * for commands built at run time (app-update-*). */
  command: string;
  /** Which dangerous kinds it may use. */
  allows: string[];
  /** Why this is safe enough, in plain words. */
  reason: string;
}

export function loadAllowlist(definitionsDir: string): { commands: AllowEntry[]; sources: SourceAllow[] } {
  const data = JSON.parse(fs.readFileSync(path.join(definitionsDir, 'safety-allowlist.json'), 'utf8')) as { commands: AllowEntry[]; sources: SourceAllow[] };
  for (const e of data.commands) if (!e.command || !Array.isArray(e.allows) || !e.reason || e.reason.length < 20) throw new Error(`Bad safety allowlist entry: ${JSON.stringify(e)}`);
  return data;
}

const allowed = (list: AllowEntry[], id: string, kind: string) => list.some((e) => (e.command.endsWith('*') ? id.startsWith(e.command.slice(0, -1)) : e.command === id) && e.allows.includes(kind));

/** Dangerous text in a command that the allowlist does not cover. */
export function dangerProblems(c: { id: string; exec: string; args: string[]; safety?: SafetyDef }, allow: AllowEntry[], where = ''): string[] {
  const text = [c.exec, ...c.args].join(' ');
  const out: string[] = [];
  for (const d of DANGEROUS) {
    if (!d.pattern.test(text)) continue;
    if (!allowed(allow, c.id, d.id)) out.push(`${where}"${c.id}" contains ${d.id} text (${d.pattern.exec(text)![0].trim()}) and is not on the safety allowlist`);
    else if (c.safety && !isRisky(c)) out.push(`${where}"${c.id}" contains ${d.id} text but is marked ${c.safety.level}; mark it change or remove`);
  }
  return out;
}

/** Risky recipe steps with no restore point or snapshot before them. */
export function recipeProblems(recipe: RecipeDef, platform: Platform, commands: Map<string, CommandDef>): string[] {
  const out: string[] = [];
  let net = false;
  for (const s of recipe.steps[platform] ?? []) {
    if (s.command === SAFETY_NET[platform]) net = true;
    const c = commands.get(s.command);
    if (c && wantsNet(c) && !net) out.push(`Recipe "${recipe.id}" (${platform}) runs "${c.id}", which changes the computer, before any ${SAFETY_NET[platform]} step`);
  }
  return out;
}

/** Throws unless the caller passed the confirmation the screen collects. Used by the main process handlers. */
export function requireConfirmed(confirmed: unknown, what: string): void {
  if (confirmed !== true) throw new Error(`${what} needs to be confirmed first.`);
}
