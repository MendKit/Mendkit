import { createHash } from 'crypto';
import { thisComputer } from './appsettings';

/**
 * This computer (and account) as a short key, for the bench and shop features' records. MendKit run from a
 * technician's USB stick keeps one data folder for every customer's computer it is used on, so check-ins,
 * burn-ins, the memory test request and the health check-in are tied to the computer they belong to, never to
 * the data folder or the host name. The key is a hash of the system's own id for the computer (Windows
 * MachineGuid, the Mac's hardware UUID, Linux's machine-id) and the home folder (see thisComputer), so the
 * shared job folder holds neither the raw id nor the customer's account name.
 */
export function computerKey(of: string = thisComputer()): string {
  return createHash('sha256').update(`mendkit-bench|${of}`).digest('hex').slice(0, 32);
}

export const isComputerKey = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{32}$/.test(s);

/**
 * The computer's maker, model and serial as MendKit saved them (machine.json), only when they were saved on this
 * computer: a portable MendKit carries its data folder from customer to customer, and one computer's serial must
 * never appear on another's certificate, job or report. Null means read them again.
 */
export function savedMachineFor(text: string, computer: string): { maker: string; model: string; serial: string } | null {
  try {
    const m = JSON.parse(text);
    if (!m || typeof m !== 'object' || !isComputerKey(computer) || m.computer !== computer) return null;
    return { maker: String(m.maker ?? ''), model: String(m.model ?? ''), serial: String(m.serial ?? '') };
  } catch {
    return null;
  }
}
