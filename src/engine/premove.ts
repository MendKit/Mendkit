/**
 * The pre-move report: before a migration starts, what it will move, reinstall, copy across or leave behind,
 * and why. Several parts of MendKit add a section each (user folders and settings, Windows items such as Wi-Fi
 * and printers, programs), all in this one shape, so the screen, the customer copy and the results read the same.
 */

/**
 * - move: copied as it is (files, settings).
 * - reinstall: installed fresh on the new computer (winget, the Store, Homebrew, the package manager), then its
 *   settings are brought across.
 * - copy: no installer source, so the program itself is copied across and test-started (technician mode).
 * - manual: cannot be moved by MendKit; `detail`, `before` and `after` say what the person does instead.
 * - skip: found but left behind on purpose (caches, items already on the new computer, unticked).
 */
export type Verdict = 'move' | 'reinstall' | 'copy' | 'manual' | 'skip';

export interface ReportItem {
  /** Unique within its section; used for ticks and for matching results back to the report. */
  id: string;
  name: string;
  verdict: Verdict;
  /** One plain sentence: what will happen, or why not and what to do instead. */
  detail: string;
  bytes?: number;
  files?: number;
  /** Ticked to be included. 'manual' and 'skip' items are information and are never ticked. */
  selected: boolean;
  /** To do on the OLD computer before the move, such as signing out of a license that is tied to it. */
  before?: string;
  /** To do on the NEW computer afterwards, such as signing in again. */
  after?: string;
  /** Extra detail shown only in technician mode (paths, registry keys, package ids). */
  technical?: string;
}

export interface ReportSection {
  id: string;
  title: string;
  items: ReportItem[];
}

export interface PreMoveReport {
  computer: string;
  system: 'win32' | 'darwin' | 'linux';
  /** ISO time the report was made. */
  made: string;
  sections: ReportSection[];
  /** Rough time for everything ticked, at a measured or assumed speed. */
  estimate?: { bytes: number; seconds: number; speed: string };
}

/** A section supplier: each part of MendKit that adds to the report exports one of these. */
export type SectionProvider = () => Promise<ReportSection | null>;

export function totals(r: PreMoveReport): { bytes: number; files: number; selected: number; manual: number } {
  let bytes = 0, files = 0, selected = 0, manual = 0;
  for (const s of r.sections) {
    for (const i of s.items) {
      if (i.verdict === 'manual') manual++;
      if (!i.selected) continue;
      selected++;
      bytes += i.bytes ?? 0;
      files += i.files ?? 0;
    }
  }
  return { bytes, files, selected, manual };
}

/** Collects the sections; a provider that fails adds a section saying so instead of stopping the report. */
export async function buildReport(computer: string, system: PreMoveReport['system'], providers: { id: string; title: string; run: SectionProvider }[]): Promise<PreMoveReport> {
  const sections: ReportSection[] = [];
  for (const p of providers) {
    try {
      const s = await p.run();
      if (s && s.items.length) sections.push(s);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sections.push({ id: p.id, title: p.title, items: [{ id: 'error', name: p.title, verdict: 'manual', selected: false, detail: `This part could not be checked: ${msg}` }] });
    }
  }
  return { computer, system, made: new Date().toISOString(), sections };
}
