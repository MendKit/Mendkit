import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Registry reading and writing for program settings and copied programs (Windows), with every value's exact
 * type kept: a REG_EXPAND_SZ value is read without expanding %NAME% and written back as REG_EXPAND_SZ.
 *
 * Values travel as JSON. The PowerShell scripts take their input from a JSON file named in an environment
 * variable, never from the command line, so nothing read from a computer is ever expanded or parsed as a
 * command. The in-memory implementation has the same rules, so the tests run anywhere; the Windows CI runs
 * the real scripts.
 */

export type RegType = 'String' | 'ExpandString' | 'MultiString' | 'DWord' | 'QWord' | 'Binary' | 'None';

/** One value. String and ExpandString: the text as stored. MultiString: the lines. DWord: 0 to 4294967295. QWord: decimal text. Binary and None: base64. */
export interface RegValue {
  n: string;
  t: RegType;
  d: string | string[] | number;
}

/** One key and its own values (subkeys are listed as keys of their own). */
export interface RegKeyDump {
  key: string;
  values: RegValue[];
}

export interface ReadRequest {
  keys: string[];
  /** Pattern sources (case-insensitive) for subkey paths under a key to leave out, written relative to it ("FM\\FolderHistory"). */
  skipKeys?: string[];
  /** Pattern sources (case-insensitive) for value names to leave out (passwords, tokens). */
  skipValues?: string[];
  /** Stop after this many values; the result then says it was cut short. */
  max?: number;
}

export interface ApplyOp {
  key: string;
  n: string;
  t: RegType;
  d: string | string[] | number;
  /** set: replace what is there (the old value is captured first). add: only write when the value does not exist. */
  mode: 'set' | 'add';
  /** Only make sure the key exists (a key with no values of its own). */
  keyOnly?: boolean;
}

export interface PrevValue {
  exists: boolean;
  t?: RegType;
  d?: string | string[] | number;
}

export interface ApplyResult {
  results: { key: string; n: string; done: 'wrote' | 'kept' | 'same' | 'failed' | 'key'; prev: PrevValue; err?: string }[];
  /** The topmost keys this run created (they did not exist before). */
  createdKeys: string[];
  /** A write failed, and every value already written was put back. */
  rolledBack: boolean;
}

export interface UndoValue {
  key: string;
  n: string;
  wrote: { t: RegType; d: string | string[] | number };
  prev: PrevValue;
}

export interface UndoResult {
  results: { key: string; n: string; done: 'restored' | 'removed' | 'changed' | 'gone' | 'failed'; err?: string }[];
  keys: { key: string; done: 'removed' | 'gone' | 'failed'; err?: string }[];
}

export interface RegistryIO {
  read(req: ReadRequest): Promise<{ dumps: RegKeyDump[]; truncated: boolean }>;
  apply(ops: ApplyOp[]): Promise<ApplyResult>;
  undo(values: UndoValue[], deleteKeys: string[]): Promise<UndoResult>;
  /** Which of these keys exist now. */
  exists(keys: string[]): Promise<string[]>;
}

const HIVES: Record<string, string> = { HKCU: 'HKCU', HKEY_CURRENT_USER: 'HKCU', HKLM: 'HKLM', HKEY_LOCAL_MACHINE: 'HKLM' };

/** "HKEY_CURRENT_USER\Software\x" or "HKCU:\Software\x" as "HKCU\Software\x"; null for any other hive. */
export function normKey(key: string): string | null {
  const m = /^(HKCU|HKLM|HKEY_CURRENT_USER|HKEY_LOCAL_MACHINE):?\\+(.+?)\\*$/i.exec(key.trim());
  if (!m) return null;
  const hive = HIVES[m[1].toUpperCase()];
  const rest = m[2].replace(/\\{2,}/g, '\\');
  if (!rest || rest.split('\\').some((s) => !s || s === '.' || s === '..')) return null;
  return `${hive}\\${rest}`;
}

const lc = (k: string) => k.toLowerCase();
export const sameValue = (a: { t?: RegType; d?: unknown }, b: { t?: RegType; d?: unknown }): boolean => a.t === b.t && JSON.stringify(a.d) === JSON.stringify(b.d);

/** Checks a value is well formed for its type, so a bad record is refused before anything is written. */
export function valueProblem(v: { t: RegType; d: unknown }): string | null {
  switch (v.t) {
    case 'String':
    case 'ExpandString':
      return typeof v.d === 'string' ? null : 'text expected';
    case 'MultiString':
      return Array.isArray(v.d) && v.d.every((x) => typeof x === 'string') ? null : 'a list of lines expected';
    case 'DWord':
      return typeof v.d === 'number' && Number.isInteger(v.d) && v.d >= 0 && v.d <= 0xffffffff ? null : 'a number from 0 to 4294967295 expected';
    case 'QWord':
      return typeof v.d === 'string' && /^\d{1,20}$/.test(v.d) && BigInt(v.d) <= 0xffffffffffffffffn ? null : 'a whole number as text expected';
    case 'Binary':
    case 'None':
      return typeof v.d === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(v.d) ? null : 'base64 expected';
    default:
      return 'unknown type';
  }
}

// ---------------------------------------------------------------------------------------------------------
// In memory (tests, and the planning code on any system)
// ---------------------------------------------------------------------------------------------------------

/** A registry held in memory with the same rules as the PowerShell scripts. Keys are compared without regard to case. */
export class MemoryRegistry implements RegistryIO {
  /** key (lower case) -> { name as written, values by lower-case name } */
  keys = new Map<string, { name: string; values: Map<string, RegValue> }>();

  set(key: string, v: RegValue): void {
    this.ensure(key);
    this.keys.get(lc(key))!.values.set(lc(v.n), { ...v });
  }

  get(key: string, n: string): RegValue | undefined {
    return this.keys.get(lc(key))?.values.get(lc(n));
  }

  private ensure(key: string): string | null {
    const parts = key.split('\\');
    let created: string | null = null;
    for (let i = 2; i <= parts.length; i++) {
      const k = parts.slice(0, i).join('\\');
      if (!this.keys.has(lc(k))) {
        this.keys.set(lc(k), { name: k, values: new Map() });
        created ??= k;
      }
    }
    return created;
  }

  async exists(keys: string[]): Promise<string[]> {
    return keys.filter((k) => this.keys.has(lc(k)));
  }

  async read(req: ReadRequest): Promise<{ dumps: RegKeyDump[]; truncated: boolean }> {
    const skipK = (req.skipKeys ?? []).map((s) => new RegExp(s, 'i'));
    const skipV = (req.skipValues ?? []).map((s) => new RegExp(s, 'i'));
    const max = req.max ?? 20000;
    const dumps: RegKeyDump[] = [];
    let count = 0;
    let truncated = false;
    for (const top of req.keys) {
      const all = [...this.keys.values()].filter((k) => lc(k.name) === lc(top) || lc(k.name).startsWith(lc(top) + '\\')).sort((a, b) => a.name.localeCompare(b.name));
      for (const k of all) {
        const rel = k.name.slice(top.length + 1);
        if (rel && skipK.some((r) => r.test(rel) || rel.split('\\').some((_, i, a) => r.test(a.slice(0, i + 1).join('\\'))))) continue;
        const values = [...k.values.values()].filter((v) => !skipV.some((r) => r.test(v.n)));
        if (count + values.length > max) {
          truncated = true;
          break;
        }
        count += values.length;
        dumps.push({ key: k.name, values: values.map((v) => ({ ...v })) });
      }
    }
    return { dumps, truncated };
  }

  async apply(ops: ApplyOp[]): Promise<ApplyResult> {
    const res: ApplyResult = { results: [], createdKeys: [], rolledBack: false };
    const done: { op: ApplyOp; prev: PrevValue }[] = [];
    for (const op of ops) {
      if (op.keyOnly) {
        const created = this.ensure(op.key);
        if (created && !res.createdKeys.some((k) => lc(created).startsWith(lc(k) + '\\') || lc(k) === lc(created))) res.createdKeys.push(created);
        res.results.push({ key: op.key, n: '', done: 'key', prev: { exists: false } });
        continue;
      }
      const cur = this.get(op.key, op.n);
      const prev: PrevValue = cur ? { exists: true, t: cur.t, d: cur.d } : { exists: false };
      const bad = valueProblem(op);
      if (bad) {
        res.results.push({ key: op.key, n: op.n, done: 'failed', prev, err: bad });
        // All or nothing, as the PowerShell script does.
        for (const d of done.reverse()) {
          if (d.prev.exists) this.set(d.op.key, { n: d.op.n, t: d.prev.t!, d: d.prev.d! });
          else this.keys.get(lc(d.op.key))?.values.delete(lc(d.op.n));
        }
        for (const k of res.createdKeys) this.deleteTree(k);
        res.createdKeys = [];
        res.rolledBack = true;
        return res;
      }
      if (cur && op.mode === 'add') {
        res.results.push({ key: op.key, n: op.n, done: sameValue(cur, op) ? 'same' : 'kept', prev });
        continue;
      }
      if (cur && sameValue(cur, op)) {
        res.results.push({ key: op.key, n: op.n, done: 'same', prev });
        continue;
      }
      const created = this.ensure(op.key);
      if (created && !res.createdKeys.some((k) => lc(created).startsWith(lc(k) + '\\') || lc(k) === lc(created))) res.createdKeys.push(created);
      this.keys.get(lc(op.key))!.values.set(lc(op.n), { n: op.n, t: op.t, d: op.d });
      done.push({ op, prev });
      res.results.push({ key: op.key, n: op.n, done: 'wrote', prev });
    }
    return res;
  }

  /** Creates empty keys (a copied program's keys with no values), reporting the topmost ones it made. */
  async createKeys(keys: string[]): Promise<string[]> {
    const out: string[] = [];
    for (const k of keys) {
      const c = this.ensure(k);
      if (c && !out.some((x) => lc(c).startsWith(lc(x) + '\\'))) out.push(c);
    }
    return out;
  }

  private deleteTree(key: string): void {
    for (const k of [...this.keys.keys()]) if (k === lc(key) || k.startsWith(lc(key) + '\\')) this.keys.delete(k);
  }

  async undo(values: UndoValue[], deleteKeys: string[]): Promise<UndoResult> {
    const res: UndoResult = { results: [], keys: [] };
    for (const v of [...values].reverse()) {
      const cur = this.get(v.key, v.n);
      if (!cur) {
        res.results.push({ key: v.key, n: v.n, done: v.prev.exists ? 'changed' : 'gone' });
        continue;
      }
      if (!sameValue(cur, v.wrote)) {
        res.results.push({ key: v.key, n: v.n, done: 'changed' });
        continue;
      }
      if (v.prev.exists) {
        this.set(v.key, { n: v.n, t: v.prev.t!, d: v.prev.d! });
        res.results.push({ key: v.key, n: v.n, done: 'restored' });
      } else {
        this.keys.get(lc(v.key))!.values.delete(lc(v.n));
        res.results.push({ key: v.key, n: v.n, done: 'removed' });
      }
    }
    for (const k of deleteKeys) {
      if (!this.keys.has(lc(k))) res.keys.push({ key: k, done: 'gone' });
      else {
        this.deleteTree(k);
        res.keys.push({ key: k, done: 'removed' });
      }
    }
    return res;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Windows: PowerShell scripts. Input from the JSON file in $env:MK_IN, output to the file in $env:MK_OUT.
// ---------------------------------------------------------------------------------------------------------

/** Opens a hive in its 64-bit view (WOW6432Node is named in the path when it is meant), and converts values to and from JSON. */
const PS_COMMON = String.raw`
$ErrorActionPreference = 'Stop'
$in = Get-Content -LiteralPath $env:MK_IN -Raw -Encoding UTF8 | ConvertFrom-Json
function MkBase($h) { if ($h -eq 'HKLM') { [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64) } else { [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64) } }
function MkSplit($k) { $i = $k.IndexOf('\'); @($k.Substring(0, $i), $k.Substring($i + 1)) }
function MkOpen($k, $write) { $p = MkSplit $k; $b = MkBase $p[0]; $b.OpenSubKey($p[1], [bool]$write) }
function MkGet($key, $n) {
  $kind = $key.GetValueKind($n)
  $v = $key.GetValue($n, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  switch ($kind.ToString()) {
    'String' { return @{ t = 'String'; d = [string]$v } }
    'ExpandString' { return @{ t = 'ExpandString'; d = [string]$v } }
    'MultiString' { return @{ t = 'MultiString'; d = @([string[]]$v) } }
    'DWord' { return @{ t = 'DWord'; d = [uint32][BitConverter]::ToUInt32([BitConverter]::GetBytes([int32]$v), 0) } }
    'QWord' { return @{ t = 'QWord'; d = ([uint64][BitConverter]::ToUInt64([BitConverter]::GetBytes([int64]$v), 0)).ToString() } }
    'Binary' { return @{ t = 'Binary'; d = [Convert]::ToBase64String([byte[]]$v) } }
    default { if ($v -is [byte[]]) { return @{ t = 'None'; d = [Convert]::ToBase64String([byte[]]$v) } } else { return @{ t = 'None'; d = '' } } }
  }
}
function MkData($t, $d) {
  switch ($t) {
    'MultiString' { return ,[string[]]@($d | ForEach-Object { [string]$_ }) }
    'DWord' { return [BitConverter]::ToInt32([BitConverter]::GetBytes([uint32][uint64]$d), 0) }
    'QWord' { return [BitConverter]::ToInt64([BitConverter]::GetBytes([uint64]::Parse([string]$d)), 0) }
    'Binary' { return ,[byte[]][Convert]::FromBase64String([string]$d) }
    'None' { return ,[byte[]][Convert]::FromBase64String([string]$d) }
    default { return [string]$d }
  }
}
function MkKind($t) { if ($t -eq 'None') { [Microsoft.Win32.RegistryValueKind]::None } else { [Microsoft.Win32.RegistryValueKind]$t } }
function MkSame($a, $t, $d) { if ($null -eq $a) { return $false }; if ($a.t -ne $t) { return $false }; if ($t -eq 'MultiString') { return (@($a.d) -join "\0") -ceq (@($d) -join "\0") }; return ([string]$a.d) -ceq ([string]$d) }
function MkCurrent($k, $n) { $key = MkOpen $k $false; if ($null -eq $key) { return $null }; try { if ($key.GetValueNames() -notcontains $n) { return $null }; return (MkGet $key $n) } finally { $key.Close() } }
function MkSave($obj) { $json = $obj | ConvertTo-Json -Depth 8 -Compress; [IO.File]::WriteAllText($env:MK_OUT, $json, (New-Object Text.UTF8Encoding($false))) }
`;

/**
 * Reads keys and everything under them. Values whose names match skipValues, and subkeys matching skipKeys, are never
 * read. A value of a type .NET cannot name ("Unknown": big-endian DWORDs, resource lists, programs' own type numbers)
 * is left out: it could only be written back as REG_NONE, which is another type.
 */
export const REG_READ_SCRIPT =
  PS_COMMON +
  String.raw`
$skipK = @($in.skipKeys | Where-Object { $_ }); $skipV = @($in.skipValues | Where-Object { $_ }); $max = [int]$in.max; if ($max -le 0) { $max = 20000 }
$dumps = New-Object System.Collections.ArrayList; $count = 0; $cut = $false
function MkSkipK($rel) { if (-not $rel) { return $false }; $parts = $rel.Split('\'); for ($i = 1; $i -le $parts.Count; $i++) { $p = ($parts[0..($i - 1)] -join '\'); foreach ($s in $skipK) { if ($p -match $s) { return $true } } }; return $false }
function MkWalk($top, $k) {
  if ($script:cut) { return }
  $rel = if ($k.Length -gt $top.Length) { $k.Substring($top.Length + 1) } else { '' }
  if (MkSkipK $rel) { return }
  $key = MkOpen $k $false
  if ($null -eq $key) { return }
  try {
    $vals = New-Object System.Collections.ArrayList
    foreach ($n in $key.GetValueNames()) { $skip = $false; foreach ($s in $skipV) { if ($n -match $s) { $skip = $true } }; if ($skip) { continue }; if ($key.GetValueKind($n).ToString() -eq 'Unknown') { continue }; $v = MkGet $key $n; [void]$vals.Add(@{ n = $n; t = $v.t; d = $v.d }) }
    if ($script:count + $vals.Count -gt $max) { $script:cut = $true; return }
    $script:count += $vals.Count
    [void]$dumps.Add(@{ key = $k; values = @($vals) })
    foreach ($s in $key.GetSubKeyNames()) { MkWalk $top "$k\$s" }
  } finally { $key.Close() }
}
foreach ($t in @($in.keys)) { MkWalk $t $t }
MkSave @{ dumps = @($dumps); truncated = $cut }
`;

/**
 * Writes values. "set" captures the old value first; "add" leaves an existing value alone. All or nothing: if
 * one write fails, the values already written are put back and the keys this run created are removed, and
 * the script says so. Each value keeps the type it is given.
 */
export const REG_APPLY_SCRIPT =
  PS_COMMON +
  String.raw`
$results = New-Object System.Collections.ArrayList; $created = New-Object System.Collections.ArrayList; $done = New-Object System.Collections.ArrayList; $rolled = $false
function MkEnsure($k) {
  $p = MkSplit $k; $b = MkBase $p[0]; $parts = $p[1].Split('\'); $path = ''
  for ($i = 0; $i -lt $parts.Count; $i++) {
    $path = if ($path) { "$path\$($parts[$i])" } else { $parts[$i] }
    $e = $b.OpenSubKey($path, $false)
    if ($null -eq $e) { $full = "$($p[0])\$path"; $inside = $false; foreach ($c in $created) { if ($full.StartsWith("$c\", [StringComparison]::OrdinalIgnoreCase)) { $inside = $true } }; if (-not $inside) { [void]$created.Add($full) }; $n = $b.CreateSubKey($path); $n.Close() } else { $e.Close() }
  }
  $b.OpenSubKey($p[1], $true)
}
try {
  foreach ($o in @($in.ops)) {
    if ($o.keyOnly) { $key = MkEnsure $o.key; $key.Close(); [void]$results.Add(@{ key = $o.key; n = ''; done = 'key'; prev = @{ exists = $false } }); continue }
    $cur = MkCurrent $o.key $o.n
    $prev = if ($null -eq $cur) { @{ exists = $false } } else { @{ exists = $true; t = $cur.t; d = $cur.d } }
    if ($null -ne $cur -and $o.mode -eq 'add') { [void]$results.Add(@{ key = $o.key; n = $o.n; done = $(if (MkSame $cur $o.t $o.d) { 'same' } else { 'kept' }); prev = $prev }); continue }
    if (MkSame $cur $o.t $o.d) { [void]$results.Add(@{ key = $o.key; n = $o.n; done = 'same'; prev = $prev }); continue }
    $key = MkEnsure $o.key
    try { $key.SetValue([string]$o.n, (MkData $o.t $o.d), (MkKind $o.t)) } finally { $key.Close() }
    [void]$done.Add(@{ o = $o; prev = $prev })
    [void]$results.Add(@{ key = $o.key; n = $o.n; done = 'wrote'; prev = $prev })
  }
} catch {
  $msg = $_.Exception.Message
  [void]$results.Add(@{ key = $o.key; n = $o.n; done = 'failed'; prev = @{ exists = $false }; err = $msg })
  $done.Reverse()
  foreach ($x in $done) { try { $key = MkOpen $x.o.key $true; if ($x.prev.exists) { $key.SetValue([string]$x.o.n, (MkData $x.prev.t $x.prev.d), (MkKind $x.prev.t)) } else { $key.DeleteValue([string]$x.o.n, $false) }; $key.Close() } catch { } }
  foreach ($c in $created) { try { $p = MkSplit $c; (MkBase $p[0]).DeleteSubKeyTree($p[1], $false) } catch { } }
  $created.Clear(); $rolled = $true
}
MkSave @{ results = @($results); createdKeys = @($created); rolledBack = $rolled }
`;

/**
 * Puts values back: only a value that is still exactly what MendKit wrote is changed (to the old value, or
 * removed when there was none). Keys listed in deleteKeys are ones MendKit created; they are removed with
 * everything under them.
 */
export const REG_UNDO_SCRIPT =
  PS_COMMON +
  String.raw`
$results = New-Object System.Collections.ArrayList; $keys = New-Object System.Collections.ArrayList
$vals = @($in.values); [array]::Reverse($vals)
foreach ($v in $vals) {
  try {
    $cur = MkCurrent $v.key $v.n
    if ($null -eq $cur) { [void]$results.Add(@{ key = $v.key; n = $v.n; done = $(if ($v.prev.exists) { 'changed' } else { 'gone' }) }); continue }
    if (-not (MkSame $cur $v.wrote.t $v.wrote.d)) { [void]$results.Add(@{ key = $v.key; n = $v.n; done = 'changed' }); continue }
    $key = MkOpen $v.key $true
    try { if ($v.prev.exists) { $key.SetValue([string]$v.n, (MkData $v.prev.t $v.prev.d), (MkKind $v.prev.t)); $d = 'restored' } else { $key.DeleteValue([string]$v.n, $false); $d = 'removed' } } finally { $key.Close() }
    [void]$results.Add(@{ key = $v.key; n = $v.n; done = $d })
  } catch { [void]$results.Add(@{ key = $v.key; n = $v.n; done = 'failed'; err = $_.Exception.Message }) }
}
foreach ($k in @($in.deleteKeys)) {
  try { $e = MkOpen $k $false; if ($null -eq $e) { [void]$keys.Add(@{ key = $k; done = 'gone' }); continue }; $e.Close(); $p = MkSplit $k; (MkBase $p[0]).DeleteSubKeyTree($p[1], $false); [void]$keys.Add(@{ key = $k; done = 'removed' }) } catch { [void]$keys.Add(@{ key = $k; done = 'failed'; err = $_.Exception.Message }) }
}
MkSave @{ results = @($results); keys = @($keys) }
`;

export const REG_EXISTS_SCRIPT =
  PS_COMMON +
  String.raw`
$found = @(foreach ($k in @($in.keys)) { $e = MkOpen $k $false; if ($null -ne $e) { $e.Close(); $k } })
MkSave @{ found = $found }
`;

/** Runs one of the scripts above with its input in a private temporary folder, which is removed afterwards. */
export async function runPsJson<T>(script: string, input: unknown, timeoutMs = 300000): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-reg-'));
  const inFile = path.join(dir, 'in.json');
  const outFile = path.join(dir, 'out.json');
  try {
    fs.writeFileSync(inFile, JSON.stringify(input), 'utf8');
    const encoded = Buffer.from(`$ProgressPreference='SilentlyContinue';${script}`, 'utf16le').toString('base64');
    const { code, err } = await new Promise<{ code: number | null; err: string }>((resolve) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, env: { ...process.env, MK_IN: inFile, MK_OUT: outFile } });
      let e = '';
      p.stderr.on('data', (d) => (e += String(d)));
      p.stdout.resume();
      const timer = setTimeout(() => p.kill(), timeoutMs);
      p.on('close', (c) => {
        clearTimeout(timer);
        resolve({ code: c, err: e });
      });
      p.on('error', (x) => {
        clearTimeout(timer);
        resolve({ code: null, err: String(x) });
      });
    });
    if (!fs.existsSync(outFile)) throw new Error(`The registry could not be read or changed${err ? `: ${err.trim().split('\n')[0]}` : ` (PowerShell ended with code ${code})`}`);
    return JSON.parse(fs.readFileSync(outFile, 'utf8').replace(/^﻿/, '')) as T;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const list = <T>(x: T | T[] | null | undefined): T[] => (Array.isArray(x) ? x : x === null || x === undefined ? [] : [x]);

/** PowerShell turns a one-item list into the item itself; this puts the lists back. */
function fixValue(v: RegValue): RegValue {
  return v.t === 'MultiString' ? { ...v, d: list(v.d as string[]).map(String) } : v;
}

/** The real registry, through PowerShell. Windows only. */
export const windowsRegistryIO: RegistryIO = {
  async read(req) {
    const r = await runPsJson<{ dumps: RegKeyDump[]; truncated: boolean }>(REG_READ_SCRIPT, req);
    return { dumps: list(r.dumps).map((d) => ({ key: d.key, values: list(d.values).map(fixValue) })), truncated: !!r.truncated };
  },
  async apply(ops) {
    const r = await runPsJson<ApplyResult>(REG_APPLY_SCRIPT, { ops });
    return { results: list(r.results), createdKeys: list(r.createdKeys), rolledBack: !!r.rolledBack };
  },
  async undo(values, deleteKeys) {
    const r = await runPsJson<UndoResult>(REG_UNDO_SCRIPT, { values, deleteKeys });
    return { results: list(r.results), keys: list(r.keys) };
  },
  async exists(keys) {
    const r = await runPsJson<{ found: string[] }>(REG_EXISTS_SCRIPT, { keys });
    return list(r.found);
  },
};
