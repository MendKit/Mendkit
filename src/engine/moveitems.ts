/**
 * The migration items added for Outlook, fonts, game saves and the settings folder, on the sending side (where
 * they are on this computer or on an old drive) and on the receiving side (where they land). Programs' own
 * settings are added by the programs part of MendKit through src/main/movehooks.ts, not here.
 */
import * as fs from 'fs';
import * as path from 'path';
import { GameDef, GameDirs, gameItems, gameRoots } from './gamesaves';
import { ItemSpec } from './migrate';
import { OldProfile } from './olddrive';
import { Platform } from './types';

export interface MoveDirs extends GameDirs {
  platform: Platform;
}

/** The id of the folder that carries the settings bundle's files (wallpaper, certificates, the printer export). */
export const SETTINGS_ITEM = 'mk-settings';

const exists = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const namesIn = (dir: string, re: RegExp): string[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && re.test(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
};

/** Outlook's local folders in a Windows profile (live or on an old drive). */
function outlookItems(local: string, roaming: string): ItemSpec[] {
  const out: ItemSpec[] = [];
  const o = path.join(local, 'Microsoft', 'Outlook');
  // .pst files in Outlook's own folder (Documents\Outlook Files already moves with Documents). Never .ost: those download again.
  if (namesIn(o, /\.pst$/i).length) out.push({ id: 'outlook-pst', label: 'Outlook data files (.pst)', root: o, only: namesIn(o, /\.pst$/i) });
  const sig = path.join(roaming, 'Microsoft', 'Signatures');
  if (exists(sig)) out.push({ id: 'outlook-signatures', label: 'Outlook signatures', root: sig });
  const tpl = path.join(roaming, 'Microsoft', 'Templates');
  if (namesIn(tpl, /\.oft$/i).length || exists(tpl)) out.push({ id: 'outlook-templates', label: 'Outlook templates', root: tpl, ext: ['.oft'] });
  const rc = path.join(o, 'RoamCache');
  const ac = namesIn(rc, /^Stream_Autocomplete.*\.dat$/i);
  if (ac.length) out.push({ id: 'outlook-autocomplete', label: 'Outlook address autocomplete list', root: rc, only: ac });
  return out;
}

/** Fonts this person installed (not the system's own). */
function fontItems(platform: Platform, home: string, localAppData?: string): ItemSpec[] {
  if (platform === 'win32') return [{ id: 'fonts', label: 'Fonts you installed', root: path.join(localAppData ?? path.join(home, 'AppData', 'Local'), 'Microsoft', 'Windows', 'Fonts'), ext: ['.ttf', '.otf', '.ttc', '.fon', '.otc'] }];
  if (platform === 'darwin') return [{ id: 'fonts', label: 'Fonts you installed', root: path.join(home, 'Library', 'Fonts') }];
  return [
    { id: 'fonts', label: 'Fonts you installed', root: path.join(home, '.local', 'share', 'fonts') },
    { id: 'fonts-old', label: 'Fonts you installed (older folder)', root: path.join(home, '.fonts') },
  ];
}

/** Sending side, this computer: Outlook, fonts, game saves and the settings folder (when there is one). */
export function moreItems(d: MoveDirs, games: GameDef[], settingsDir?: string | null): ItemSpec[] {
  const out: ItemSpec[] = [];
  if (d.platform === 'win32') out.push(...outlookItems(d.localAppData ?? path.join(d.home, 'AppData', 'Local'), d.appData ?? path.join(d.home, 'AppData', 'Roaming')));
  out.push(...fontItems(d.platform, d.home, d.localAppData));
  out.push(...gameItems(games, d.platform, d, exists));
  if (settingsDir) out.push({ id: SETTINGS_ITEM, label: 'Settings from the old computer', root: settingsDir });
  return out;
}

/**
 * Receiving side: where each of those items lands on this computer. Outlook's data files go to Documents\Outlook
 * Files (where Outlook looks for them), and on a Mac or Linux computer the Windows-only parts go to Documents
 * so nothing is lost. The settings folder lands in MendKit's own data folder, never among the customer's files.
 */
export function moreRoots(d: MoveDirs, games: GameDef[], settingsDir: string, from?: string): Record<string, string> {
  const docs = d.documents ?? path.join(d.home, 'Documents');
  const r: Record<string, string> = {};
  r['outlook-pst'] = path.join(docs, 'Outlook Files');
  r['outlook-autocomplete'] = path.join(docs, 'Outlook Files', 'Autocomplete from old computer');
  if (d.platform === 'win32') {
    const roaming = d.appData ?? path.join(d.home, 'AppData', 'Roaming');
    r['outlook-signatures'] = path.join(roaming, 'Microsoft', 'Signatures');
    r['outlook-templates'] = path.join(roaming, 'Microsoft', 'Templates');
  } else {
    r['outlook-signatures'] = path.join(docs, 'Outlook signatures');
    r['outlook-templates'] = path.join(docs, 'Outlook templates');
  }
  const fonts = fontItems(d.platform, d.home, d.localAppData)[0].root;
  r.fonts = fonts;
  r['fonts-old'] = fonts;
  Object.assign(r, gameRoots(games, d.platform, d, from));
  r[SETTINGS_ITEM] = settingsDir;
  return r;
}

const child = (dir: string, name: string): string => {
  try {
    const hit = fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.isDirectory() && e.name.toLowerCase() === name.toLowerCase());
    return hit ? path.join(dir, hit.name) : path.join(dir, name);
  } catch {
    return path.join(dir, name);
  }
};

/** Sending side, an old drive: the same items, found inside the old profile whatever the letter case. */
export function oldMoreItems(p: OldProfile, games: GameDef[], settingsDir?: string | null): ItemSpec[] {
  const out: ItemSpec[] = [];
  const h = p.home;
  if (p.platform === 'win32') {
    const appData = child(h, 'AppData');
    out.push(...outlookItems(child(appData, 'Local'), child(appData, 'Roaming')));
    out.push(...fontItems('win32', h, child(appData, 'Local')).map((i) => ({ ...i, root: path.join(child(appData, 'Local'), 'Microsoft', 'Windows', 'Fonts') })));
    out.push(...gameItems(games, 'win32', { home: h, appData: child(appData, 'Roaming'), localAppData: child(appData, 'Local'), documents: child(h, 'Documents'), programFilesX86: child(p.systemRoot, 'Program Files (x86)') }, exists));
  } else {
    out.push(...fontItems(p.platform, h));
    out.push(...gameItems(games, p.platform, { home: h }, exists));
  }
  if (settingsDir) out.push({ id: SETTINGS_ITEM, label: 'Settings from the old computer', root: settingsDir });
  return out;
}
