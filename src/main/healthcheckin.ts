import { app, BrowserWindow, ipcMain } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { computerKey } from '../engine/computerkey';
import { cleanHealthSettings, HealthFinding, healthFindings, healthNotification, HealthSettings, onHere, worstLevel } from '../engine/healthcheckin';
import { requireConfirmed } from '../engine/safety';
import { Engine } from '../engine/runner';
import { Catalog, RunSummary } from '../engine/types';
import { notify } from './batch3';
import { healthFacts, probeRun } from './healthprobe';

/**
 * Health check-in on the customer's computer: turned on at hand-back with the customer's agreement, checked
 * after each monthly light maintenance, and shown as a notification naming the problem and the shop. The
 * customer can turn it off on the Dashboard. Nothing is sent: "Email the shop" opens a draft (Get help's own
 * email) in the customer's mail program.
 */

export interface HealthCtx {
  engine: Engine;
  catalog: Catalog;
  logDir: string;
  getWin: () => BrowserWindow | null;
  settings: { helpContact?: { name: string; email: string; phone: string } };
  portable: boolean;
  technician: () => boolean;
}

const file = () => path.join(app.getPath('userData'), 'health-checkin.json');
function readSaved(): HealthSettings {
  try {
    return cleanHealthSettings(JSON.parse(fs.readFileSync(file(), 'utf8')));
  } catch {
    return cleanHealthSettings({});
  }
}
/** The setting as it applies to this computer: off unless it was turned on here (its own key). */
export function readHealth(): HealthSettings {
  const s = readSaved();
  return onHere(s, computerKey()) ? s : { ...s, on: false };
}
const writeHealth = (s: HealthSettings) => fs.writeFileSync(file(), JSON.stringify(s, null, 1));

/** The findings saved as an ordinary MendKit result, so Reports lists it and Get help can email it. */
export function saveHealthRun(logDir: string, findings: HealthFinding[], when = new Date(), job: number | null = null): RunSummary {
  const base = path.join(logDir, `${when.toISOString().replace(/[:.]/g, '-')}_health-checkin`);
  const level = worstLevel(findings);
  const s: RunSummary = {
    id: 'health-checkin',
    // The shop's job number travels in the title, so the email draft names it.
    title: job ? `Health check-in (shop job ${job})` : 'Health check-in',
    kind: 'recipe',
    startedAt: when.toISOString(),
    finishedAt: new Date().toISOString(),
    outcome: 'completed',
    overall: level,
    needsRestart: false,
    logFile: `${base}.log`,
    steps: findings.map((f) => ({ command: `health-${f.id}`, name: f.title, status: f.level === 'problem' ? 'failed' : 'ok', exitCode: null, seconds: 0, friendly: { level: f.level, title: f.title, message: f.message } })),
  };
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(s.logFile, [`MendKit health check-in, ${when.toLocaleString()}`, ...findings.map((f) => `[${f.level}] ${f.title}: ${f.message}`), `Finished ${new Date().toLocaleString()} - completed`].join('\n') + '\n');
  fs.writeFileSync(`${base}.json`, JSON.stringify(s, null, 2));
  return s;
}

let ctxRef: HealthCtx | null = null;

async function check(summary: RunSummary | null): Promise<{ summary: RunSummary; findings: HealthFinding[] }> {
  const c = ctxRef!;
  const facts = await healthFacts({ userData: app.getPath('userData'), summary: summary ?? (await probeRun(c.engine, c.catalog)) });
  const findings = healthFindings(facts);
  const s = saveHealthRun(c.logDir, findings, new Date(), readHealth().job);
  if (readSaved().computer === computerKey()) writeHealth({ ...readSaved(), lastRun: s.startedAt, lastLevel: s.overall });
  return { summary: s, findings };
}

function tell(summary: RunSummary, findings: HealthFinding[]): boolean {
  const c = ctxRef!;
  const n = healthNotification(findings, readHealth());
  if (!n) return false;
  const showIt = () => {
    const w = c.getWin();
    w?.restore();
    w?.show();
    w?.webContents.send('mendkit:health', { logFile: summary.logFile });
  };
  notify(n.title, n.body, showIt);
  // The window opens on the results too, in case the notification is missed.
  const w = c.getWin();
  if (w) w.webContents.send('mendkit:health', { logFile: summary.logFile });
  return true;
}

/**
 * After the monthly light maintenance (unattended): when the health check-in is on, checks and, if anything
 * needs attention, tells the customer. True when the customer was told (MendKit stays open on the results).
 */
export async function healthAfterMaintenance(s: RunSummary): Promise<boolean> {
  if (!ctxRef || !readHealth().on) return false;
  try {
    const r = await check(s);
    return tell(r.summary, r.findings);
  } catch {
    return false;
  }
}

export function registerHealthCheckin(ctx: HealthCtx): void {
  ctxRef = ctx;
  const contact = () => ctx.settings.helpContact ?? { name: '', email: '', phone: '' };

  ipcMain.handle('health-status', () => {
    const c = contact();
    let last: { logFile: string; summary: RunSummary } | null = null;
    // Only this computer's own checks: a data folder that came from another computer shows none of its results.
    if (readSaved().computer === computerKey()) try {
      const names = fs.readdirSync(ctx.logDir).filter((n) => n.endsWith('_health-checkin.json')).sort();
      if (names.length) {
        const summary = JSON.parse(fs.readFileSync(path.join(ctx.logDir, names[names.length - 1]), 'utf8')) as RunSummary;
        last = { logFile: summary.logFile, summary };
      }
    } catch {
      /* none yet */
    }
    return { settings: readHealth(), contactReady: !!c.name.trim() && !!(c.email.trim() || c.phone.trim()), contact: c, portable: ctx.portable, last };
  });

  ipcMain.handle('health-enable', (_e, confirmed?: boolean, job?: number | null) => {
    // Turned on only at hand-back, after the technician has asked the customer: the screen's question says so.
    requireConfirmed(confirmed, 'Turning on the health check-in (the customer must agree)');
    if (!ctx.technician()) throw new Error('The health check-in is turned on by the technician, in Technician mode.');
    if (ctx.portable) throw new Error('This copy of MendKit runs from a USB stick or a portable folder that leaves with you. Install MendKit on this computer first, then turn the health check-in on.');
    const c = contact();
    if (!c.name.trim() || !(c.email.trim() || c.phone.trim())) throw new Error('Fill in Technician contact (Get help) first: the shop\'s name and an email or phone number, so the customer knows who to contact.');
    const s: HealthSettings = { ...readSaved(), on: true, computer: computerKey(), since: new Date().toISOString(), shop: { name: c.name, phone: c.phone, email: c.email }, job: Number.isInteger(job) && (job as number) > 0 ? (job as number) : null };
    writeHealth(s);
    return s;
  });

  ipcMain.handle('health-disable', () => {
    // The customer can turn it off at any time, from the Dashboard, with no question.
    // Only this computer's own setting is changed; one saved for another computer is left as it is.
    if (readSaved().computer !== computerKey()) return readHealth();
    const s = { ...readSaved(), on: false };
    writeHealth(s);
    return s;
  });

  ipcMain.handle('health-check-now', async () => {
    if (ctx.engine.isBusy()) throw new Error('Another job is running. Wait for it to finish first.');
    const r = await check(null);
    return { summary: r.summary, findings: r.findings, notification: healthNotification(r.findings, readHealth()) };
  });
}
