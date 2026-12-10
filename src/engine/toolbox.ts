/**
 * The repair toolbox: catalog commands in groups, ticked and run in one job, in the toolbox's own order,
 * with the restore point or snapshot first whenever a ticked repair changes something.
 */
import * as fs from 'fs';
import * as path from 'path';
import { isRisky, SAFETY_NET, wantsNet } from './safety';
import { Catalog, CommandDef, Platform } from './types';

export interface ToolboxGroup {
  id: string;
  title: string;
  about: string;
  win32: string[];
  darwin: string[];
  linux: string[];
  /** The title and line for one system, where the shared ones do not fit it ("Windows parts" on a Mac). */
  text?: Partial<Record<Platform, { title?: string; about?: string }>>;
}

export interface Toolbox {
  groups: ToolboxGroup[];
  recommended: Record<Platform, string[]>;
}

export const loadToolbox = (defsDir: string): Toolbox => JSON.parse(fs.readFileSync(path.join(defsDir, 'toolbox.json'), 'utf8'));

export interface ToolboxItem {
  id: string;
  name: string;
  description: string;
  level: string;
  warn: string;
  undo: string;
  admin: boolean;
  needsRestart: boolean;
  minutes: number;
  recommended: boolean;
}

/** The groups for this computer, with only the commands its catalog has. Empty groups are left out. */
export function toolboxGroups(tb: Toolbox, catalog: Catalog): { id: string; title: string; about: string; items: ToolboxItem[] }[] {
  const rec = new Set(tb.recommended[catalog.platform] ?? []);
  return tb.groups
    .map((g) => ({
      id: g.id,
      title: g.text?.[catalog.platform]?.title ?? g.title,
      about: g.text?.[catalog.platform]?.about ?? g.about,
      items: (g[catalog.platform] ?? [])
        .map((id) => catalog.commands.get(id))
        .filter((c): c is CommandDef => !!c)
        .map((c) => ({ id: c.id, name: c.name, description: c.description, level: c.safety?.level ?? 'read', warn: c.safety?.warn ?? '', undo: c.safety?.undo ?? '', admin: !!c.admin, needsRestart: !!c.needsRestart, minutes: c.typicalMinutes ?? 1, recommended: rec.has(c.id) })),
    }))
    .filter((g) => g.items.length);
}

/**
 * The ticked commands in toolbox order, whether the run must be confirmed, and the restore point or
 * snapshot to save first (null when nothing ticked changes anything, or this computer cannot save one).
 * Ids that are not in this computer's toolbox are refused.
 */
export function toolboxPlan(tb: Toolbox, catalog: Catalog, ids: unknown): { steps: CommandDef[]; risky: boolean; net: string | null } {
  const want = new Set((Array.isArray(ids) ? ids : []).map(String));
  const order = tb.groups.flatMap((g) => g[catalog.platform] ?? []);
  for (const id of want) if (!order.includes(id) || !catalog.commands.has(id)) throw new Error(`"${id}" is not in the repair toolbox on this computer.`);
  const steps = [...new Set(order)].filter((id) => want.has(id)).map((id) => catalog.commands.get(id)!);
  if (!steps.length) throw new Error('Nothing is ticked. Tick the repairs to run, then try again.');
  const net = SAFETY_NET[catalog.platform];
  return { steps, risky: steps.some(isRisky), net: steps.some(wantsNet) && catalog.commands.has(net) ? net : null };
}

/** Problems with the toolbox file against each system's full command list (for the tests). */
export function toolboxProblems(tb: Toolbox, ids: Record<Platform, Set<string>>): string[] {
  const out: string[] = [];
  const seenGroups = new Set<string>();
  for (const p of ['win32', 'darwin', 'linux'] as Platform[]) {
    const all = tb.groups.flatMap((g) => g[p] ?? []);
    for (const id of all) {
      if (!ids[p].has(id)) out.push(`${p}: "${id}" is not in the catalog`);
      if (id === SAFETY_NET[p]) out.push(`${p}: "${id}" is added by itself and should not be listed`);
    }
    for (const id of new Set(all)) if (all.filter((x) => x === id).length > 1) out.push(`${p}: "${id}" is listed twice`);
    for (const id of tb.recommended[p] ?? []) if (!all.includes(id)) out.push(`${p}: recommended "${id}" is not in any group`);
  }
  for (const g of tb.groups) {
    if (seenGroups.has(g.id)) out.push(`group "${g.id}" is listed twice`);
    seenGroups.add(g.id);
    if (!g.title || !g.about) out.push(`group "${g.id}" needs a title and a line about it`);
    // A Mac or Linux computer must not be told about Windows.
    for (const p of ['darwin', 'linux'] as Platform[]) {
      if (!(g[p] ?? []).length) continue;
      const shown = `${g.text?.[p]?.title ?? g.title} ${g.text?.[p]?.about ?? g.about}`;
      if (/windows/i.test(shown)) out.push(`group "${g.id}" talks about Windows on ${p}: give it its own "text" there`);
    }
  }
  return out;
}
