import { app, ipcMain, shell } from 'electron';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { onPath } from '../engine/catalog';
import { ActionStep, Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { thisComputer } from '../engine/appsettings';
import { AddedAdmin, addedAdminProblems, addedAdminRecord, Authorisation, authorisationProblems, linuxAddAdminScript, LocalAccount, newAccountNameProblem, newPasswordProblem, OWNERSHIP_CHECKS, RECOVERY_GUIDES, RECOVERY_PAGES, removeAddedAdminCommand, resetRefusal, resetStep, RESET_WARNINGS, stdinRunner, WIN_ADD_ADMIN_SCRIPT } from '../engine/signin';
import { CommandDef, Platform, RunSummary } from '../engine/types';
import { readCheckIns } from './checkin';
import { resultSteps } from './seclib';
import { lossFor, readAccounts } from './signinprobe';
import { isElevated } from './system';

/**
 * Sign-in help (Technician mode): official recovery pages for Microsoft and Apple accounts, a local account's
 * password reset by an administrator on the same computer, a password reset disk, and a safety-net administrator.
 * Owner-authorised ways only: the owner's confirmation is recorded first, the main process refuses without it, and
 * passwords travel only from the screen to the system's own tool's standard input. They are never logged or kept.
 */
export function registerSignin(ctx: { engine: Engine; technician: () => boolean }): void {
  const { engine } = ctx;
  const platform = process.platform as Platform;
  const userData = () => app.getPath('userData');
  const authFile = () => path.join(userData(), 'signin-authorisations.json');
  const addedFile = () => path.join(userData(), 'signin-added-admins.json');
  const readList = <T>(f: string): T[] => {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      return Array.isArray(j) ? j : [];
    } catch {
      return [];
    }
  };
  const techOnly = () => {
    if (!ctx.technician()) throw new Error('Sign-in help is for technicians: turn on Technician mode first.');
  };
  const canAsk = () => platform === 'linux' && onPath('pkexec');
  // Only a confirmation recorded on this computer: MendKit from a USB stick carries its records to the next one.
  const findAuth = (id: unknown): Authorisation | null => readList<Authorisation>(authFile()).find((a) => a.id === String(id) && a.computer === thisComputer()) ?? null;
  const authLine = (a: Authorisation, what: string) =>
    resultSteps([{ id: 'record-signin-auth', title: "Owner's confirmation", level: 'info', message: `${what}, asked for by ${a.owner}. Ownership checked by: ${OWNERSHIP_CHECKS.find((c) => c.id === a.check)?.label ?? a.check}${a.detail ? ` (${a.detail})` : ''}. Recorded ${new Date(a.when).toLocaleString()}${a.technician ? ` by ${a.technician}` : ''}.` }]);

  ipcMain.handle('signin-info', async () => {
    const { accounts, problem } = await readAccounts();
    const now = new Date();
    return {
      platform,
      elevated: isElevated(),
      canAsk: canAsk(),
      problem: problem ?? '',
      accounts: accounts.map((a) => ({ ...a, refusal: resetRefusal(a, { platform, elevated: isElevated(), canAsk: canAsk(), auth: { id: 'x', when: now.toISOString(), owner: 'xxx', check: 'photo-id', detail: '', technician: '', account: a.id, accountName: a.name, action: 'reset' }, now }) })),
      guides: RECOVERY_GUIDES.map((g) => ({ ...g, pages: g.pages.map((p) => ({ id: p, label: RECOVERY_PAGES[p].label, url: RECOVERY_PAGES[p].url })) })),
      warnings: RESET_WARNINGS[platform],
      checks: OWNERSHIP_CHECKS,
      checkins: readCheckIns().filter((c) => !c.closed).map((c) => ({ id: c.id, label: `${c.customer.name || 'Customer'}: ${c.device || 'computer'}, ${new Date(c.created).toLocaleDateString()}` })),
    };
  });

  ipcMain.handle('signin-loss', async (_e, id: string) => {
    const acc = (await readAccounts()).accounts.find((a) => a.id === String(id));
    return acc ? lossFor(acc) : [];
  });

  /** Records the owner's confirmation (no password), for one account and one action. */
  ipcMain.handle('signin-authorise', async (_e, a: Partial<Authorisation>) => {
    techOnly();
    const clean = (v: unknown, n: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    const rec: Authorisation = { id: new Date().toISOString().replace(/[:.]/g, '-'), when: new Date().toISOString(), owner: clean(a?.owner, 120), check: clean(a?.check, 40), detail: clean(a?.detail, 400), technician: clean(a?.technician, 80), account: clean(a?.account, 200), accountName: clean(a?.accountName, 80), action: a?.action === 'add-admin' ? 'add-admin' : 'reset', computer: thisComputer() };
    const ci = clean(a?.checkin, 60);
    if (ci && readCheckIns().some((c) => c.id === ci)) rec.checkin = ci;
    const bad = authorisationProblems(rec);
    if (bad.length) throw new Error(bad[0]);
    fs.writeFileSync(authFile(), JSON.stringify([...readList<Authorisation>(authFile()), rec], null, 2));
    // On a Mac the reset is done in System Settings, not by MendKit: the confirmation goes into the job record on its own.
    if (platform === 'darwin') await engine.runActions('signin-auth', `Owner's confirmation for ${rec.accountName}`, 'command', authLine(rec, rec.action === 'reset' ? `Password reset for ${rec.accountName} (in System Settings)` : `Administrator ${rec.accountName} added (in System Settings)`), { elevated: isElevated() });
    return { id: rec.id, when: rec.when };
  });

  ipcMain.handle('signin-reset', async (_e, accountId: string, authId: string, password: string, again: string, acknowledged: boolean, confirmed?: boolean): Promise<RunSummary> => {
    requireConfirmed(confirmed, 'Resetting a password');
    techOnly();
    if (acknowledged !== true) throw new Error('Tick the box that says the owner understands what becomes unreadable.');
    const acc = (await readAccounts()).accounts.find((a) => a.id === String(accountId));
    if (!acc) throw new Error('That account was not found. Read the accounts again.');
    const auth = findAuth(authId);
    const why = resetRefusal(acc, { platform, elevated: isElevated(), canAsk: canAsk(), auth, now: new Date(), computer: thisComputer() });
    if (why) throw new Error(why);
    const pw = newPasswordProblem(password, again, acc.name);
    if (pw) throw new Error(pw);
    const steps: ActionStep[] = [...authLine(auth!, `Password reset for the local account ${acc.name}`), resetStep(platform, acc, String(password), { elevated: isElevated() })];
    return engine.runSteps('signin-reset', `Reset the password of ${acc.name}`, 'command', steps, { elevated: isElevated() });
  });

  ipcMain.handle('signin-add-admin', async (_e, name: string, full: string, authId: string, password: string, again: string, confirmed?: boolean): Promise<RunSummary> => {
    requireConfirmed(confirmed, 'Adding an administrator account');
    techOnly();
    if (platform === 'darwin') throw new Error('On a Mac, add the account in System Settings, Users & Groups, Add User, and choose Administrator. MendKit opens it from this screen.');
    const { accounts } = await readAccounts();
    const n = String(name ?? '').trim();
    const nameBad = newAccountNameProblem(n, platform, accounts.map((a) => a.name));
    if (nameBad) throw new Error(nameBad);
    const auth = findAuth(authId);
    if (!auth || authorisationProblems(auth).length || auth.action !== 'add-admin' || auth.account !== `new:${n.toLowerCase()}`) throw new Error('Record the owner\'s confirmation for adding this account first.');
    if (Date.now() - new Date(auth.when).getTime() > 12 * 3600 * 1000) throw new Error('The recorded confirmation is more than 12 hours old. Record it again.');
    if (platform === 'win32' && !isElevated()) throw new Error('Adding an administrator needs administrator rights. Restart MendKit as administrator (Dashboard).');
    if (platform === 'linux' && !isElevated() && !canAsk()) throw new Error('Adding an account needs the administrator password, and this computer has no way for MendKit to ask for it (pkexec). Use the desktop\'s Users settings instead.');
    const pwBad = newPasswordProblem(password, again, n);
    if (pwBad) throw new Error(pwBad);
    const fullName = String(full ?? '').replace(/[\u0000-\u001f"]/g, ' ').trim().slice(0, 60) || 'Safety-net administrator';
    const group = fs.existsSync('/etc/group') && /^sudo:/m.test(fs.readFileSync('/etc/group', 'utf8')) ? 'sudo' : 'wheel';
    const cmd = platform === 'win32' ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; ${WIN_ADD_ADMIN_SCRIPT(n, fullName)}`] : [...(isElevated() ? [] : ['pkexec']), '/bin/sh', '-c', linuxAddAdminScript(n, fullName, group)];
    let out = '';
    const step: ActionStep = {
      id: 'signin-add-admin',
      name: `Add the administrator account ${n}`,
      admin: platform === 'win32',
      ok: `${n} is an administrator on this computer. Write its password down for the owner and keep it somewhere safe, away from the computer. The Undo Center can remove the account.`,
      problem: `${n} could not be added. The log says why.`,
      notes: [{ pattern: 'ACCOUNT_EXISTS', level: 'problem', message: `There is already an account called ${n}.` }, { pattern: 'POLICY', level: 'problem', message: 'Windows refused the password because it does not meet this computer\'s password rules. Choose a longer one and try again.' }, { pattern: 'Not authorized|dismissed', level: 'skipped', message: 'The administrator password was not given, so nothing was changed.' }],
      action: async (write) => {
        write(`Adding ${n}. The password is passed to the system directly and is not written anywhere.\n`);
        const r = await stdinRunner(cmd[0], cmd.slice(1), `${password}\n`);
        out = r.out.split(String(password)).join('********');
        write(`${out}\n`);
        return r.code === 0 ? { ok: true } : { ok: false, note: `Exit code ${r.code}` };
      },
    };
    const summary = await engine.runSteps('signin-add-admin', `Add a safety-net administrator (${n})`, 'command', [...authLine(auth, `Safety-net administrator ${n} added`), step], { elevated: isElevated() });
    const rec = addedAdminRecord(platform, n, out);
    if (summary.steps.find((s) => s.command === 'signin-add-admin')?.status === 'ok' && rec) fs.writeFileSync(addedFile(), JSON.stringify([...readList<AddedAdmin>(addedFile()), rec], null, 2));
    return summary;
  });

  ipcMain.handle('signin-added-list', () => readList<AddedAdmin>(addedFile()).filter((r) => !addedAdminProblems(r, platform).length).map((r) => ({ id: r.id, when: r.when, name: r.name })));
  ipcMain.handle('signin-added-remove', async (_e, id: string, confirmed?: boolean): Promise<RunSummary> => {
    requireConfirmed(confirmed, 'Removing an account MendKit added');
    const r = readList<AddedAdmin>(addedFile()).find((x) => x.id === String(id));
    if (!r) throw new Error('MendKit has no record of that account. It may have been removed already.');
    const bad = addedAdminProblems(r, platform);
    if (bad.length) throw new Error(`MendKit will not use this record, because ${bad[0]}.`);
    const [exec, ...args] = removeAddedAdminCommand(r);
    const cmd: CommandDef = { id: 'signin-added-remove', name: `Remove the account ${r.name}`, description: '', exec: platform === 'linux' && !isElevated() ? 'pkexec' : exec, args: platform === 'linux' && !isElevated() ? [exec, ...args] : args, admin: platform === 'win32', literalArgs: true, safety: { level: 'remove', warn: `Removes the account ${r.name} that MendKit added. Its home folder is kept.`, undo: 'Add the account again from Sign-in help.' }, friendly: { title: `Account ${r.name}`, ok: `${r.name} was removed. Its home folder, if it was ever used, is still there.`, problem: `${r.name} could not be removed.`, notes: [{ pattern: 'NOT_AS_MENDKIT_LEFT_IT', level: 'attention', message: `The account called ${r.name} is not the one MendKit added (it was removed or replaced), so it was left alone.` }] } };
    const summary = await engine.runSteps('signin-added-remove', `Remove the account ${r.name}`, 'command', [cmd], { elevated: isElevated() });
    if (summary.steps[0]?.status === 'ok' || /NOT_AS_MENDKIT_LEFT_IT/.test(summary.steps[0]?.friendly.message ?? '')) fs.writeFileSync(addedFile(), JSON.stringify(readList<AddedAdmin>(addedFile()).filter((x) => x.id !== r.id), null, 2));
    return summary;
  });

  /** The Forgotten Password Wizard, Windows' own way to make a reset disk for the account signed in (local accounts only). */
  ipcMain.handle('signin-reset-disk', async () => {
    if (platform !== 'win32') throw new Error('Password reset disks are a Windows feature.');
    const me = (await readAccounts()).accounts.find((a) => a.current);
    if (me && me.source !== 'local') throw new Error(`${me.name} signs in with a ${me.source === 'microsoft' ? 'Microsoft' : 'work or school'} account, which a reset disk cannot help: its password is reset online. A reset disk only works for local accounts.`);
    spawn('rundll32.exe', ['keymgr.dll,PRShowSaveWizardExW'], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
    return true;
  });

  ipcMain.handle('signin-open', async (_e, what: string) => {
    const page = RECOVERY_PAGES[String(what)];
    if (page) return shell.openExternal(page.url);
    if (what === 'accounts') {
      if (platform === 'win32') return shell.openExternal('ms-settings:otherusers');
      if (platform === 'darwin') return spawn('open', ['x-apple.systempreferences:com.apple.Users-Groups-Settings.extension'], { detached: true, stdio: 'ignore' }).unref();
      for (const p of ['gnome-control-center', 'cinnamon-settings', 'systemsettings', 'mate-about-me']) {
        if (onPath(p)) return spawn(p, p === 'gnome-control-center' ? ['users'] : p === 'cinnamon-settings' ? ['user'] : [], { detached: true, stdio: 'ignore' }).unref();
      }
      throw new Error('No users settings program was found. Use "sudo passwd <name>" in Terminal.');
    }
    throw new Error('Unknown page');
  });
}
