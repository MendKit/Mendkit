/**
 * The move record and the final top-up.
 *
 * While files arrive, the new computer writes down each one: where it went, its size, the old computer's date
 * for it and its SHA-256. Before hand-back, "Top up" runs the move again and uses that record:
 *  - a file not changed on the old computer since the main move is skipped, even if it was removed here since
 *    (a top-up does not bring back what the customer deleted);
 *  - a file changed on the old computer replaces MendKit's own earlier copy only when that copy is exactly as
 *    MendKit left it (same SHA-256), so nobody's work is lost;
 *  - if the customer changed that copy here, the new version is saved beside it ("(migrated)");
 *  - if the customer deleted that copy here, it is not brought back, not even in its newer version;
 *  - a file that is new on the old computer arrives as usual.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ArrivedFile, MovedBefore, TopUpSummary } from './migrate';

export interface MoveRecordLine {
  item: string;
  rel: string;
  target: string;
  size: number;
  mtime: number;
  sha256: string;
  when: string;
}

export interface MoveRecordInfo {
  /** The other computer's MendKit id (or its name, for an older MendKit). */
  peer: string;
  peerName: string;
  firstMove: string;
  lastMove: string;
  files: number;
}

/** The record for one old computer, kept in MendKit's data folder (moves/<peer>.jsonl plus an info file). */
export class MoveRecord {
  private map = new Map<string, MoveRecordLine>();
  private pending: string[] = [];
  private flushed = Date.now();
  constructor(readonly dir: string, readonly peer: string, private peerName = peer) {
    try {
      for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const e = JSON.parse(line) as MoveRecordLine;
          if (e && typeof e.item === 'string' && typeof e.rel === 'string' && /^[0-9a-f]{64}$/.test(e.sha256)) this.map.set(key(e.item, e.rel), e);
        } catch {
          /* a damaged line is skipped */
        }
      }
    } catch {
      /* no record yet */
    }
  }

  static safeId(peer: string): string {
    return peer.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64) || 'peer';
  }

  get file(): string {
    return path.join(this.dir, `${MoveRecord.safeId(this.peer)}.jsonl`);
  }

  get size(): number {
    return this.map.size;
  }

  get(item: string, rel: string): MovedBefore | undefined {
    return this.map.get(key(item, rel));
  }

  add(f: ArrivedFile): void {
    const e: MoveRecordLine = { item: f.item, rel: f.rel, target: f.target, size: f.size, mtime: Math.floor(f.mtime), sha256: f.sha256, when: new Date().toISOString() };
    this.map.set(key(e.item, e.rel), e);
    this.pending.push(JSON.stringify(e));
    // Written out often, so a move stopped part-way (MendKit closed, the connection dropped) can be run again
    // and skip what already arrived.
    if (this.pending.length >= 500 || Date.now() - this.flushed > 3000) this.flush();
  }

  /** Appends what arrived since the last flush (a later line for the same file wins when it is read again). */
  flush(): void {
    this.flushed = Date.now();
    if (!this.pending.length) return;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.file, this.pending.join('\n') + '\n');
    this.pending = [];
    const infoFile = this.file.replace(/\.jsonl$/, '.json');
    let info: MoveRecordInfo | null = null;
    try {
      info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    } catch {
      /* first time */
    }
    const now = new Date().toISOString();
    fs.writeFileSync(infoFile, JSON.stringify({ peer: this.peer, peerName: this.peerName, firstMove: info?.firstMove ?? now, lastMove: now, files: this.map.size }, null, 2));
  }
}

const key = (item: string, rel: string) => `${item}/${rel}`;

/** The old computers a move record exists for, newest first. */
export function listMoveRecords(dir: string): MoveRecordInfo[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .flatMap((f) => {
        try {
          const i = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) as MoveRecordInfo;
          return i && typeof i.peer === 'string' ? [i] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.lastMove.localeCompare(a.lastMove));
  } catch {
    return [];
  }
}

/** Plain words for what a top-up changed. */
export function topUpWords(t: TopUpSummary): string {
  const parts: string[] = [];
  if (t.added.length) parts.push(`${t.added.length} new ${t.added.length === 1 ? 'file' : 'files'} copied`);
  if (t.updated.length) parts.push(`${t.updated.length} ${t.updated.length === 1 ? 'file' : 'files'} brought up to date (not changed on this computer since the main move)`);
  if (t.keptBoth.length) parts.push(`${t.keptBoth.length} ${t.keptBoth.length === 1 ? 'file was' : 'files were'} changed on both computers, so the newer version from the old one is saved beside it as "(migrated)"`);
  const gone = t.deletedHere?.length ?? 0;
  if (gone) parts.push(`${gone} ${gone === 1 ? 'file' : 'files'} changed on the old computer ${gone === 1 ? 'was' : 'were'} left out, because ${gone === 1 ? 'it was' : 'they were'} deleted on this computer since the main move`);
  if (!parts.length) return `Nothing changed on the old computer since the main move (${t.unchanged.toLocaleString()} files checked).`;
  return `${parts.join('; ')}. ${t.unchanged.toLocaleString()} files had not changed.`;
}
