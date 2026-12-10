import { app } from 'electron';
import * as path from 'path';

/**
 * Folder of the PowerShell scripts. In an installed copy they are unpacked beside the app's archive
 * (app.asar.unpacked), because PowerShell cannot read files inside the archive.
 */
export function scriptsDir(): string {
  return path.join(app.getAppPath().replace(/app\.asar$/, 'app.asar.unpacked'), 'definitions', 'scripts');
}

/**
 * The program that starts MendKit again later (the monthly schedule, scheduled jobs). An AppImage runs
 * from a temporary mount (APPDIR) that is gone once it closes, so the AppImage file itself is started.
 */
export function selfProgram(): string {
  const { APPIMAGE, APPDIR } = process.env;
  if (process.platform === 'linux' && APPIMAGE && APPDIR && process.execPath.startsWith(APPDIR)) return APPIMAGE;
  return process.execPath;
}
