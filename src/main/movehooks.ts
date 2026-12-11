/**
 * =====================================================================================================
 *  PLUG-IN POINT for other parts of MendKit that add to a migration (the programs part: verdicts per
 *  program, program settings, programs copied across, licences to deactivate).
 * =====================================================================================================
 *
 * Nothing else in the migration code needs editing to plug in. Two lists:
 *
 * 1. REPORT_PROVIDERS: sections of the pre-move report. Each entry is { id, title, run }, where run is a
 *    SectionProvider (src/engine/premove.ts) and may also take the ReportContext below. A provider that
 *    throws becomes a section that says it could not be checked; the rest of the report still shows.
 *    Items with verdict move/reinstall/copy get a tick box; their results come back through `results` on
 *    the supplier below (or show as "No result" in the after-move report).
 *
 * 2. ITEM_SUPPLIERS: extra things to move. Each supplier gives ItemSpecs (src/engine/migrate.ts) for the
 *    sending side and the roots (where each item id lands) for the receiving side, on this computer or for
 *    an old drive. Item ids must be unique (prefix them: "prog-..."). Files of an item never replace a file
 *    on the new computer (the transfer's own rule). Anything that CHANGES the new computer's settings after
 *    the files arrive (registry imports, program registration) must go through the safety system
 *    (safety.level with warn and undo, definitions/safety-allowlist.json, a confirmFirst question on the
 *    screen and requireConfirmed in the main process); afterArrival is only for notes and file-level work.
 *
 * Example (the programs part):
 *   import { programsSection, programItems } from './programs';
 *   REPORT_PROVIDERS.push({ id: 'programs', title: 'Programs', run: programsSection });
 *   ITEM_SUPPLIERS.push(programItems);
 */
import { ItemSpec } from '../engine/migrate';
import { OldProfile } from '../engine/olddrive';
import { ItemResult, ReportSection } from '../engine/premove';
import { Platform } from '../engine/types';

export type MoveRole = 'send' | 'receive' | 'backup' | 'restore' | 'olddrive';

/** What a provider or supplier is told about the move. */
export interface MoveContext {
  role: MoveRole;
  /** The system MendKit runs on. */
  platform: Platform;
  /** This account's home folder. */
  home: string;
  /** Copy from an old drive: the old profile being copied. */
  old?: OldProfile;
  /** Receiving side: the system and home folder of the computer the files come from, when known. */
  from?: { platform?: string; home?: string; user?: string };
}

export interface ReportProviderEntry {
  id: string;
  title: string;
  run: (ctx?: MoveContext) => Promise<ReportSection | null>;
}

export interface ItemSupplier {
  id: string;
  /** Sending side (send, backup, olddrive): the items to move from this computer or the old drive. Return an array; a Promise is waited for when sending and backing up, but not for an old drive (ctx.old), where it must be an array. */
  items?: (ctx: MoveContext) => ItemSpec[] | Promise<ItemSpec[]>;
  /** Receiving side (receive, restore, olddrive): where each item id lands on this computer. */
  roots?: (ctx: MoveContext) => Record<string, string>;
  /** After files arrived: plain-language notes for the results screen. Must not change settings (see above). */
  afterArrival?: (ctx: MoveContext, arrived: string[]) => Promise<string[]>;
  /** After the move: results per report item, keyed "<section id>/<item id>". */
  results?: (ctx: MoveContext) => Promise<ItemResult[]>;
}

/** Sections of the pre-move report added by other parts of MendKit, in report order after the built-in ones. */
export const REPORT_PROVIDERS: ReportProviderEntry[] = [];

/** Extra migration items added by other parts of MendKit. */
export const ITEM_SUPPLIERS: ItemSupplier[] = [];

// ----- Plugged in -----
// [migrate-apps] Programs: a verdict for every program, their settings, programs copied across (src/main/programs.ts).
// Its report lines and items share ids ("prog-<n>"), so the report's ticks decide what goes.
import { programsReportSection, programsSupplier } from './programs';
REPORT_PROVIDERS.push({ id: 'programs', title: 'Programs', run: programsReportSection });
ITEM_SUPPLIERS.push(programsSupplier);
