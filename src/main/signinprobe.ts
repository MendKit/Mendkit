import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import { linuxAccountsFrom, LocalAccount, lossLines, macAccountsFrom, WIN_ACCOUNTS_SCRIPT, WIN_LOSS_SCRIPT, winAccountsFrom } from '../engine/signin';
import { Platform } from '../engine/types';
import { powershellScript } from './system';

/** Sign-in help: reading the accounts on this computer. Read-only, and no Electron, so the real-machine checks use it too. */

const text = (cmd: string, args: string[]): Promise<string> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout: 30000, encoding: 'utf8' }, (_e, out) => resolve(String(out ?? ''))));

export async function readAccounts(p: Platform = process.platform as Platform): Promise<{ accounts: LocalAccount[]; problem?: string }> {
  if (p === 'win32') {
    const raw = await powershellScript(WIN_ACCOUNTS_SCRIPT, 60000);
    if (!raw) return { accounts: [], problem: 'Windows did not list its accounts. Restart MendKit and try again.' };
    return { accounts: winAccountsFrom(raw) };
  }
  const me = os.userInfo().username;
  if (p === 'darwin') {
    const list = await text('/usr/bin/dscl', ['.', '-list', '/Users', 'UniqueID']);
    const admins = await text('/usr/bin/dscl', ['.', '-read', '/Groups/admin', 'GroupMembership']);
    const names: Record<string, string> = {};
    const real = await text('/usr/bin/dscl', ['.', '-list', '/Users', 'RealName']);
    for (const l of real.split('\n')) {
      const m = /^(\S+)\s+(.+)$/.exec(l.trim());
      if (m) names[m[1]] = m[2].trim();
    }
    return { accounts: macAccountsFrom(list, admins, me, names) };
  }
  let passwd = '';
  let group = '';
  try {
    passwd = fs.readFileSync('/etc/passwd', 'utf8');
    group = fs.readFileSync('/etc/group', 'utf8');
  } catch {
    return { accounts: [], problem: 'The account list could not be read.' };
  }
  let uidMin = 1000;
  try {
    uidMin = Number(/^\s*UID_MIN\s+(\d+)/m.exec(fs.readFileSync('/etc/login.defs', 'utf8'))?.[1]) || 1000;
  } catch {
    /* the usual 1000 */
  }
  return { accounts: linuxAccountsFrom(passwd, group, me, uidMin) };
}

/** Windows: what a reset would lock away in this account's profile (counts only). */
export async function lossFor(acc: LocalAccount): Promise<string[]> {
  if (process.platform !== 'win32' || !acc.profile || !/^[a-z]:\\/i.test(acc.profile)) return [];
  return lossLines(await powershellScript(WIN_LOSS_SCRIPT(acc.profile), 30000));
}
