/**
 * Outlook: what moves, what is set up again, and the differences between classic Outlook (OUTLOOK.EXE, part of
 * Office) and the new Outlook for Windows (olk.exe, the app that replaced Mail and Calendar).
 *
 * Classic Outlook keeps local things a move has to carry: .pst data files, signatures (files in
 * %APPDATA%\Microsoft\Signatures), .oft templates and the address autocomplete cache (RoamCache). Accounts are
 * added again on the new computer (Outlook's saved passwords are locked to the old one); .ost files are only a
 * copy of a server mailbox and download again, so they are not moved.
 *
 * The new Outlook keeps mail, signatures and settings with the account: signing in brings them back. It cannot
 * use classic Outlook's signature files, and opens .pst files read-only (mail only) under Settings, Files.
 */
import { Platform } from './types';

export interface OutlookAccount {
  name: string;
  email: string;
  kind: 'Exchange or Microsoft 365' | 'IMAP' | 'POP' | 'Other';
  server?: string;
}

export interface OutlookFile {
  /** Where it is on the old computer. */
  path: string;
  bytes: number;
  /** Outlook has it open (locked), so it cannot be read until Outlook is closed. */
  open?: boolean;
  /** Already moves with another item (a .pst inside Documents moves with Documents). */
  movesWith?: string;
}

export interface OutlookInfo {
  classic: boolean;
  newOutlook: boolean;
  /** Outlook for Mac. */
  mac?: boolean;
  running?: boolean;
  accounts: OutlookAccount[];
  pst: OutlookFile[];
  ost: OutlookFile[];
  signatures: number;
  templates: number;
  autocomplete: number;
}

/**
 * The accounts of one Outlook profile, from the registry key
 * Software\Microsoft\Office\16.0\Outlook\Profiles\<profile>\9375CFF0413111d3B88A00104B2A6676\<n>.
 * The values are text stored as bytes; passwords (POP3 Password2, IMAP Password) are never read.
 */
export function outlookAccounts(entries: Record<string, string>[]): OutlookAccount[] {
  const out: OutlookAccount[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const get = (n: string) => Object.entries(e).find(([k]) => k.toLowerCase() === n.toLowerCase())?.[1]?.trim() ?? '';
    const email = get('Email') || get('Account Name');
    const name = get('Account Name') || email;
    if (!name || /^(Outlook Address Book|Outlook Data File|Personal Folders)$/i.test(name)) continue;
    const kind: OutlookAccount['kind'] = get('IMAP Server') ? 'IMAP' : get('POP3 Server') ? 'POP' : get('Service UID') || /exchange|office365|outlook\.com|hotmail|live\.com/i.test(get('Account Type') + email) ? 'Exchange or Microsoft 365' : 'Other';
    const server = get('IMAP Server') || get('POP3 Server') || undefined;
    const key = `${email.toLowerCase()}|${kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, email, kind, ...(server ? { server } : {}) });
  }
  return out;
}

/** True when an error from opening a file means another program (Outlook) holds it open. */
export function lockedByProgram(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

/** Tells whether each .pst can be read now; one Outlook holds open is marked so the report says to close Outlook. */
export async function markOpenPst(files: OutlookFile[], tryOpen: (p: string) => Promise<void>): Promise<OutlookFile[]> {
  const out: OutlookFile[] = [];
  for (const f of files) {
    try {
      await tryOpen(f.path);
      out.push({ ...f, open: false });
    } catch (err) {
      out.push({ ...f, open: lockedByProgram(err) });
    }
  }
  return out;
}

export interface OutlookPlanLine {
  id: string;
  name: string;
  verdict: 'move' | 'manual' | 'skip';
  detail: string;
  before?: string;
  after?: string;
  bytes?: number;
  files?: number;
  technical?: string;
}

/** What happens to each part of Outlook when moving to `target`, which has classic or new Outlook (or neither). */
export function outlookPlan(o: OutlookInfo, target: Platform, here: { classic: boolean; newOutlook: boolean }): OutlookPlanLine[] {
  const lines: OutlookPlanLine[] = [];
  if (!o.classic && !o.newOutlook && !o.mac) return lines;
  const close = o.running || o.pst.some((p) => p.open) ? 'Close Outlook on the old computer before the move, so its data files can be read.' : undefined;
  if (o.mac) {
    lines.push({ id: 'outlook-mac', name: 'Outlook for Mac', verdict: 'manual', detail: 'Outlook for Mac keeps its mail in its own profile. Microsoft 365, Outlook.com, Gmail and iCloud mail comes back when you sign in again.', before: 'If there are folders "On My Computer" in Outlook, export them: Outlook, File, Export, to an .olm file on the Desktop (it moves with the Desktop).', after: target === 'darwin' ? 'In Outlook on the new Mac, sign in to each account, then File, Import, the .olm file from the Desktop.' : 'Windows Outlook cannot open .olm files. Sign in to each account; mail kept on the server comes back.' });
    return lines;
  }
  const pstMoving = o.pst.filter((p) => !p.movesWith);
  const pstBytes = o.pst.reduce((n, p) => n + p.bytes, 0);
  if (o.pst.length) {
    const open = o.pst.filter((p) => p.open).length;
    const where = target === 'win32' ? (here.classic ? 'classic Outlook: File, Open & Export, Open Outlook Data File' : here.newOutlook ? 'the new Outlook: Settings, Files, Outlook data files (read-only: mail only; calendar and contacts in it need classic Outlook)' : 'Outlook, once it is installed') : target === 'darwin' ? 'Outlook for Mac: File, Import, Outlook for Windows archive file (.pst)' : 'a program that reads .pst files (Thunderbird on Linux cannot; the readpst tool converts them to mbox)';
    lines.push({
      id: 'outlook-pst',
      name: `Outlook data files (.pst), ${o.pst.length}`,
      verdict: 'move',
      detail: `${o.pst.length === 1 ? 'The data file holds' : 'These hold'} mail, contacts and calendar kept on this computer${pstMoving.length < o.pst.length ? `; ${o.pst.length - pstMoving.length} already move with Documents` : ''}. They arrive in Documents\\Outlook Files.${open ? ` ${open} ${open === 1 ? 'is' : 'are'} open in Outlook right now.` : ''}`,
      before: close,
      after: `Open each .pst in ${where}.`,
      bytes: pstBytes,
      files: o.pst.length,
      technical: o.pst.map((p) => `${p.path}${p.open ? ' (open in Outlook)' : ''}${p.movesWith ? ` (moves with ${p.movesWith})` : ''}`).join('\n'),
    });
  }
  if (o.ost.length) lines.push({ id: 'outlook-ost', name: `Offline mail copies (.ost), ${o.ost.length}`, verdict: 'skip', detail: 'Copies of mail kept on the server. They download again when the account is added, so they are not moved.', bytes: o.ost.reduce((n, p) => n + p.bytes, 0), technical: o.ost.map((p) => p.path).join('\n') });
  if (o.signatures) {
    const newOnly = target === 'win32' && here.newOutlook && !here.classic;
    lines.push({ id: 'outlook-signatures', name: 'Outlook signatures', verdict: target === 'win32' ? 'move' : 'manual', detail: target === 'win32' ? (newOnly ? 'The signature files arrive in the Signatures folder. The new Outlook keeps its signatures with the account and cannot read these files: open each one (the .htm file) in a browser, copy it and paste it into Settings, Accounts, Signatures.' : 'They arrive where classic Outlook looks for them and show under File, Options, Mail, Signatures.') : 'Signatures are files only Windows Outlook reads. They arrive in Documents so you can copy them into this computer\'s mail program.', files: o.signatures, after: newOnly ? 'In the new Outlook, recreate each signature by copying it from the .htm file.' : target === 'win32' ? undefined : 'Open each .htm signature from Documents, Outlook signatures, copy it, and paste it into the mail program\'s signature settings.' });
  }
  if (o.templates) lines.push({ id: 'outlook-templates', name: 'Outlook templates (.oft)', verdict: 'move', detail: target === 'win32' ? 'Email templates arrive in the Templates folder. Classic Outlook: New Items, More Items, Choose Form, User Templates. The new Outlook: Settings, Files, templates.' : 'Email templates arrive in Documents, Outlook templates.', files: o.templates });
  if (o.autocomplete) lines.push({ id: 'outlook-autocomplete', name: 'Address autocomplete list', verdict: o.accounts.every((a) => a.kind === 'Exchange or Microsoft 365') ? 'skip' : 'manual', detail: o.accounts.every((a) => a.kind === 'Exchange or Microsoft 365') ? 'Microsoft 365 and Exchange keep this list on the server, so it comes back by itself.' : 'The list of addresses Outlook suggests is copied to Documents, Outlook Files, Autocomplete. Outlook only uses it after it has been put in place by hand.', after: o.accounts.every((a) => a.kind === 'Exchange or Microsoft 365') ? undefined : 'Classic Outlook: add the account and send one email. Close Outlook. In Documents, Outlook Files, Autocomplete, copy the Stream_Autocomplete file into %LOCALAPPDATA%\\Microsoft\\Outlook\\RoamCache, replacing the new Stream_Autocomplete file of the same account (rename the old file to the new file\'s name). Start Outlook.' });
  if (o.accounts.length) {
    lines.push({
      id: 'outlook-accounts',
      name: `Email accounts to add again, ${o.accounts.length}`,
      verdict: 'manual',
      detail: `Outlook's saved passwords are locked to the old computer, so each account is added again: ${o.accounts.map((a) => `${a.email || a.name} (${a.kind}${a.server ? `, ${a.server}` : ''})`).join('; ')}.`,
      after: 'In Outlook, add each account with its email address and password. Mail kept on the server (Microsoft 365, Outlook.com, Gmail, IMAP) downloads again.',
      technical: o.accounts.map((a) => `${a.name} <${a.email}> ${a.kind}${a.server ? ` ${a.server}` : ''}`).join('\n'),
    });
  }
  if (o.classic) {
    const local = o.accounts.some((a) => a.kind === 'POP' || a.kind === 'Other') || o.pst.length > 0;
    lines.push({ id: 'outlook-rules', name: 'Outlook rules', verdict: local ? 'manual' : 'skip', detail: local ? 'Rules for POP accounts and data files stay on the old computer unless they are exported. Classic Outlook only exports them from its own Rules window.' : 'Rules for Microsoft 365, Exchange and Outlook.com accounts are kept on the server and come back by themselves.', before: local ? 'In classic Outlook: File, Manage Rules & Alerts, Options, Export Rules. Save the .rwz file to the Desktop (it moves with the Desktop).' : undefined, after: local ? 'In classic Outlook on the new computer: File, Manage Rules & Alerts, Options, Import Rules, and choose the .rwz file from the Desktop.' : undefined });
  }
  if (o.newOutlook && !o.classic) lines.push({ id: 'outlook-new', name: 'The new Outlook', verdict: 'manual', detail: 'The new Outlook keeps mail, signatures and settings with each account, not on this computer.', after: 'Open Outlook on the new computer and sign in to each account; mail, signatures and settings come back.' });
  return lines;
}
