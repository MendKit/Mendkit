/**
 * Remove preinstalled apps (Windows): the apps that came with Windows or the computer maker and are rarely
 * wanted. Only apps listed in definitions/bloatware.json are ever offered; anything protected there, and any
 * app Windows marks as part of the system or not removable, is never offered or removed. Each removal is
 * recorded with the app's Store ID, so the Undo Center can install it again from the Microsoft Store.
 *
 * src/main/debloat.ts reads the installed apps and runs the steps; this file decides what is offered and
 * builds the commands, so it is tested anywhere.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CommandDef } from './types';

export interface BloatApp {
  match: string;
  name: string;
  junk: boolean;
  store?: string;
  note?: string;
  /** Microsoft no longer offers it: once removed it cannot be installed again. */
  gone?: boolean;
}
export interface BloatLists {
  protected: string[];
  apps: BloatApp[];
}

export function loadBloatLists(definitionsDir: string): BloatLists {
  return JSON.parse(fs.readFileSync(path.join(definitionsDir, 'bloatware.json'), 'utf8')) as BloatLists;
}

/** A package name pattern with * for any text, matched without regard to case. */
export function globMatch(pattern: string, name: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
  return re.test(name);
}

/** One installed package, as the scan reads it. */
export interface InstalledPackage {
  name: string;
  fullName: string;
  /** Installed for the account MendKit runs in. */
  user: boolean;
  /** Set to install for every new account (provisioned). */
  provisioned: boolean;
  /** Windows' own marks: System packages and non-removable ones are never offered. */
  system: boolean;
  nonRemovable: boolean;
}

export interface Offer {
  name: string;
  title: string;
  junk: boolean;
  store?: string;
  note?: string;
  gone?: boolean;
  user: boolean;
  provisioned: boolean;
}

export const isProtected = (name: string, lists: BloatLists): boolean => lists.protected.some((p) => globMatch(p, name));

/** Package names that are safe to put in a PowerShell command: letters, digits, dots and dashes only. */
export const safeName = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9.\-]{1,120}$/.test(name);

/** What the screen offers: listed, not protected, not system, removable. Junk first, then by name. */
export function offers(installed: InstalledPackage[], lists: BloatLists): Offer[] {
  const byName = new Map<string, Offer>();
  for (const p of installed) {
    if (!safeName(p.name) || isProtected(p.name, lists) || p.system || p.nonRemovable) continue;
    const app = lists.apps.find((a) => globMatch(a.match, p.name));
    if (!app) continue;
    const o = byName.get(p.name) ?? { name: p.name, title: app.name, junk: app.junk, store: app.store, note: app.note, gone: app.gone, user: false, provisioned: false };
    o.user ||= p.user;
    o.provisioned ||= p.provisioned;
    byName.set(p.name, o);
  }
  return [...byName.values()].sort((a, b) => Number(b.junk) - Number(a.junk) || a.title.localeCompare(b.title));
}

const ps = (script: string): Pick<CommandDef, 'exec' | 'args'> => ({ exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; ${script}`] });

/**
 * The command that removes one app: for this account, and for new accounts when asked (administrator).
 * Refuses protected apps and unsafe names even if the screen asked for them.
 */
export function removeCommand(o: Pick<Offer, 'name' | 'title'>, lists: BloatLists, alsoNewAccounts: boolean): CommandDef {
  if (!safeName(o.name) || isProtected(o.name, lists) || !lists.apps.some((a) => globMatch(a.match, o.name))) throw new Error(`"${o.title}" cannot be removed by MendKit`);
  const listed = lists.apps.find((a) => globMatch(a.match, o.name));
  const gone = listed?.gone;
  // Without a Store ID MendKit can only open a Store search, and Microsoft may have retired the app.
  const way = gone ? 'Cannot be undone: Microsoft no longer offers this app.' : listed?.store ? 'Undo Center, Apps MendKit removed, Install again (from the Microsoft Store).' : 'Undo Center, Apps MendKit removed, Open in the Store, then search for it. Microsoft may no longer offer it.';
  const after = gone ? '' : listed?.store ? ' The Undo Center can install it again from the Microsoft Store.' : ' The Undo Center can open the Microsoft Store to look for it.';
  const user = `$p = @(Get-AppxPackage -Name '${o.name}'); foreach ($x in $p) { Remove-AppxPackage -Package $x.PackageFullName -ErrorAction Stop }; "REMOVED_FOR_THIS_ACCOUNT: $($p.Count)"`;
  const all = `$q = @(Get-AppxProvisionedPackage -Online | Where-Object { $_.DisplayName -eq '${o.name}' }); foreach ($x in $q) { Remove-AppxProvisionedPackage -Online -PackageName $x.PackageName -ErrorAction Stop | Out-Null }; "REMOVED_FOR_NEW_ACCOUNTS: $($q.Count)"`;
  return {
    id: `debloat-${o.name}`,
    name: `Remove ${o.title}`,
    description: `Removes ${o.title}.`,
    ...ps(alsoNewAccounts ? `${user}; ${all}` : user),
    // The package name is written into the script as it is; the engine must not replace %NAME% in it.
    literalArgs: true,
    admin: alsoNewAccounts,
    safety: { level: 'remove', warn: `Removes ${o.title}${alsoNewAccounts ? ' for this account and for accounts made from now on' : ' for this account'}.`, undo: way },
    typicalMinutes: 1,
    friendly: { title: `Remove ${o.title}`, ok: `${o.title} was removed.${after}`, problem: `${o.title} could not be removed. Close it if it is open, then try again.`, notes: [{ pattern: 'REMOVED_FOR_THIS_ACCOUNT: 0\\b', level: 'info', message: `${o.title} was not installed for this account, so there was nothing to remove here.` }] },
  };
}

/** Installs a removed app again from the Microsoft Store through winget (for this account, no administrator needed). */
export function reinstallCommand(title: string, store: string): CommandDef {
  if (!/^[0-9A-Z]{12}$/.test(store)) throw new Error('Not a Microsoft Store product ID');
  return {
    id: `reinstall-${store}`,
    name: `Install ${title} again`,
    description: `Installs ${title} from the Microsoft Store.`,
    exec: 'winget.exe',
    args: ['install', '--id', store, '--source', 'msstore', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'],
    literalArgs: true,
    admin: false,
    safety: { level: 'routine' },
    typicalMinutes: 2,
    friendly: { title: `Install ${title}`, ok: `${title} is installed again.`, problem: `${title} could not be installed from the Microsoft Store. Open the Store, search for ${title} and click Get.` },
  };
}

/**
 * The picked apps that were removed, so each one gets its Undo Center record. A step that succeeded removed its
 * app. A step that failed or was stopped may still have removed it for this account before the part for new
 * accounts failed: `after` (a scan taken after the run, null if it could not be read) tells, and such an app
 * is recorded too, so it can be installed again.
 */
export function removedApps<T extends Pick<Offer, 'name' | 'user' | 'provisioned'>>(pick: T[], status: (o: T) => string | undefined, after: InstalledPackage[] | null): T[] {
  return pick.filter((o) => {
    const s = status(o);
    if (s === 'ok') return true;
    if ((s !== 'failed' && s !== 'cancelled') || !after) return false;
    const now = after.filter((p) => p.name === o.name);
    return (o.user && !now.some((p) => p.user)) || (o.provisioned && !now.some((p) => p.provisioned) && after.some((p) => p.provisioned));
  });
}

/** What the Undo Center keeps for each removed app. */
export interface RemovedApp {
  name: string;
  title: string;
  store?: string;
  gone?: boolean;
  when: string;
  newAccounts: boolean;
}
