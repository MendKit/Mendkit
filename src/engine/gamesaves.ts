/**
 * Game saves, from MendKit's own list (definitions/gamesaves.json). Each game with a save folder becomes one
 * migration item (game-<id>). Games that save into Documents already move with Documents, and games that
 * keep saves on their own servers come back by signing in; both are only mentioned in the pre-move report.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ItemSpec } from './migrate';
import { Platform } from './types';

export interface GameDef {
  id: string;
  name: string;
  launcher?: boolean;
  where: 'folder' | 'documents' | 'server';
  paths?: Partial<Record<Platform, string>>;
  /** The same save works on Windows, Mac and Linux. */
  cross?: boolean;
  note?: string;
}

export function loadGames(defsDir: string): GameDef[] {
  const d = JSON.parse(fs.readFileSync(path.join(defsDir, 'gamesaves.json'), 'utf8')) as { games: GameDef[] };
  return d.games.filter((g) => g && /^[a-z0-9-]+$/.test(g.id) && ['folder', 'documents', 'server'].includes(g.where));
}

/** The folders a game path can start from, on one computer and account. */
export interface GameDirs {
  home: string;
  appData?: string;
  localAppData?: string;
  documents?: string;
  programFilesX86?: string;
}

/** A game's path with its tokens filled in, or null when a folder it needs is not known here. */
export function expandGamePath(tpl: string, platform: Platform, d: GameDirs): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const local = d.localAppData ?? (platform === 'win32' ? p.join(d.home, 'AppData', 'Local') : undefined);
  const map: Record<string, string | undefined> = {
    AppData: d.appData ?? (platform === 'win32' ? p.join(d.home, 'AppData', 'Roaming') : undefined),
    LocalAppData: local,
    LocalLow: local ? p.join(p.dirname(local), 'LocalLow') : undefined,
    Documents: d.documents ?? p.join(d.home, 'Documents'),
    SavedGames: platform === 'win32' ? p.join(d.home, 'Saved Games') : undefined,
    ProgramFilesX86: d.programFilesX86 ?? (platform === 'win32' ? 'C:\\Program Files (x86)' : undefined),
    Home: d.home,
    MacSupport: platform === 'darwin' ? p.join(d.home, 'Library', 'Application Support') : undefined,
    XdgConfig: platform !== 'win32' ? p.join(d.home, '.config') : undefined,
    XdgData: platform !== 'win32' ? p.join(d.home, '.local', 'share') : undefined,
  };
  let missing = false;
  const out = tpl.replace(/\{(\w+)\}/g, (_m, k: string) => {
    const v = map[k];
    if (!v) missing = true;
    return v ?? '';
  });
  if (missing) return null;
  return p.normalize(out.split('/').join(p.sep));
}

/** The items for the games whose save folder exists on this computer (the sending side). */
export function gameItems(games: GameDef[], platform: Platform, d: GameDirs, exists: (p: string) => boolean): ItemSpec[] {
  const out: ItemSpec[] = [];
  for (const g of games) {
    if (g.where !== 'folder') continue;
    const tpl = g.paths?.[platform];
    const root = tpl ? expandGamePath(tpl, platform, d) : null;
    if (root && exists(root)) out.push({ id: `game-${g.id}`, label: `${g.name} saves`, root });
  }
  return out;
}

/**
 * Where each game's saves go on this computer (the receiving side), for a sender of the given system. A save
 * that only works on its own kind of system is not accepted from another kind.
 */
export function gameRoots(games: GameDef[], platform: Platform, d: GameDirs, from?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const g of games) {
    if (g.where !== 'folder') continue;
    if (from && from !== platform && !g.cross) continue;
    const tpl = g.paths?.[platform];
    const root = tpl ? expandGamePath(tpl, platform, d) : null;
    if (root) out[`game-${g.id}`] = root;
  }
  return out;
}

/** Lines for the pre-move report about games that do not need an item: in Documents, or kept on servers. */
export function gameNotes(games: GameDef[], platform: Platform, d: GameDirs, exists: (p: string) => boolean): { id: string; name: string; detail: string; where: GameDef['where'] }[] {
  const out: { id: string; name: string; detail: string; where: GameDef['where'] }[] = [];
  for (const g of games) {
    if (g.where === 'server') out.push({ id: g.id, name: g.name, detail: g.note ?? 'Kept on the game\'s own servers: sign in on the new computer.', where: g.where });
    else if (g.where === 'documents') {
      const tpl = g.paths?.[platform];
      const root = tpl ? expandGamePath(tpl, platform, d) : null;
      if (root && exists(root)) out.push({ id: g.id, name: g.name, detail: 'These saves are in Documents, so they move with Documents.', where: g.where });
    }
  }
  return out;
}
