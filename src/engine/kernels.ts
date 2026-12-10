/**
 * Removing old Linux kernels to free space in /boot, and nothing else.
 *
 * `apt-get autoremove` removes every package the system marks as unneeded, not only kernels, so it is not used
 * here. The script below works out the kernels itself each time it runs:
 *  - the running kernel is never removed;
 *  - one other installed kernel is always kept as a fallback (the newest one that is not running: after an
 *    update that is the new kernel waiting for a restart, otherwise the previous one);
 *  - only the packages of the older kernels are removed (image, modules, headers of that exact version), and
 *    only if the package manager's own dry run shows that nothing else would go with them;
 *  - when the running kernel is not one of the installed kernel packages (a custom kernel), nothing is removed.
 * Debian, Ubuntu and Mint (apt) and Fedora, RHEL and their relatives (dnf) are covered. Other systems keep their
 * own rules (openSUSE's purge-kernels, Arch keeps one kernel per package), so the script removes nothing there.
 *
 * Run as `sh -c SCRIPT mendkit --list` it only lists (no administrator rights needed); without it, it removes.
 */
export const OLD_KERNELS_SCRIPT = [
  'list=; [ "$1" = --list ] && list=1',
  'run=$(uname -r)',
  'if command -v dpkg-query >/dev/null 2>&1 && command -v apt-get >/dev/null 2>&1; then pm=apt',
  // Debian's debug-symbol and unsigned image packages (linux-image-6.1.0-25-amd64-dbg) are not kernels of their
  // own: counted as one, the running kernel's own packages matched it and the real spare could be removed.
  "  vers=$(dpkg-query -W -f='${db:Status-Abbrev} ${Package}\\n' 'linux-image-[0-9]*' 'linux-image-unsigned-[0-9]*' 2>/dev/null | awk '$1 ~ /^.i/ {print $2}' | sed -e 's/^linux-image-unsigned-//' -e 's/^linux-image-//' | grep -vE -- '-(dbg|dbgsym|unsigned)$' | sort -uV)",
  'elif command -v rpm >/dev/null 2>&1 && command -v dnf >/dev/null 2>&1; then pm=dnf',
  '  run=${run%%+*}',
  "  vers=$(rpm -q --qf '%{VERSION}-%{RELEASE}.%{ARCH}\\n' kernel-core kernel 2>/dev/null | grep -v 'not installed' | sort -uV)",
  'else echo KERNELS_UNSUPPORTED; exit 0; fi',
  'if ! printf \'%s\\n\' "$vers" | grep -qxF "$run"; then echo "KERNELS_RUNNING_UNLISTED: $run"; exit 0; fi',
  'others=$(printf \'%s\\n\' "$vers" | grep -vxF "$run" | grep .)',
  'spare=$(printf \'%s\\n\' "$others" | tail -n 1)',
  'old=$(printf \'%s\\n\' "$others" | grep -vxF "${spare:-/}" | grep .)',
  'echo "KERNEL_RUNNING: $run"',
  '[ -n "$spare" ] && echo "KERNEL_SPARE: $spare"',
  'if [ -z "$old" ]; then echo KERNELS_NONE_OLD; exit 0; fi',
  'echo "KERNELS_OLD: $(echo $old)"',
  '[ -n "$list" ] && exit 0',
  'if [ "$pm" = apt ]; then',
  // The packages of exactly those versions, and the shared headers or tools of a version no kept kernel uses.
  // (Case patterns are written "(pattern)": an older bash ends a $(...) at a bare "pattern)".)
  // A package named for the running or spare kernel is never on the list, whatever else matched it.
  "  pkgs=$(dpkg-query -W -f='${db:Status-Abbrev} ${Package}\\n' 'linux-*' 2>/dev/null | awk '$1 ~ /^.i/ {print $2}' | while read -r p; do keep=0; for x in $run $spare; do case \"$p\" in (*-\"$x\"|*-\"$x\"-*) keep=1 ;; esac; done; [ $keep = 1 ] && continue; for v in $old; do a=${v%-*}; case \"$p\" in (*-\"$v\") echo \"$p\" ;; (*-\"$a\"|*-\"$a\"-common) k=1; for x in $run $spare; do [ \"${x%-*}\" = \"$a\" ] && k=0; done; [ $k = 1 ] && echo \"$p\" ;; esac; done; done | sort -u)",
  '  [ -n "$pkgs" ] || { echo "KERNELS_NOT_REMOVED: their packages could not be found"; exit 1; }',
  '  sim=$(LC_ALL=C apt-get -s purge $pkgs 2>&1) || { echo "$sim"; echo "KERNELS_NOT_REMOVED: apt would not remove them as asked (the log has its message)"; exit 1; }',
  "  extra=$(printf '%s\\n' \"$sim\" | awk -v want=\"$(echo $pkgs)\" 'BEGIN { n = split(want, w, \" \"); for (i = 1; i <= n; i++) ok[w[i]] = 1 } /^(Purg|Remv) / { if (!($2 in ok)) print $2 }')",
  '  [ -z "$extra" ] || { echo "KERNELS_NOT_REMOVED: removing them would also remove $(echo $extra)"; exit 1; }',
  '  DEBIAN_FRONTEND=noninteractive apt-get purge -y $pkgs || exit $?',
  'else',
  "  pkgs=$(rpm -qa --qf '%{NAME} %{VERSION}-%{RELEASE}.%{ARCH} %{NAME}-%{VERSION}-%{RELEASE}.%{ARCH}\\n' 2>/dev/null | while read -r n v full; do case \"$n\" in (kernel|kernel-core|kernel-modules|kernel-modules-*|kernel-devel|kernel-devel-matched|kernel-uki-*|kernel-debug|kernel-debug-*) for o in $old; do [ \"$v\" = \"$o\" ] && echo \"$full\"; done ;; esac; done | sort -u)",
  '  [ -n "$pkgs" ] || { echo "KERNELS_NOT_REMOVED: their packages could not be found"; exit 1; }',
  '  chk=$(LC_ALL=C rpm -e --test $pkgs 2>&1) || { echo "$chk"; echo "KERNELS_NOT_REMOVED: other packages need them (the log names them)"; exit 1; }',
  '  dnf remove -y --setopt=clean_requirements_on_remove=False $pkgs || exit $?',
  'fi',
  'echo "KERNELS_REMOVED: $(echo $old)"',
  'echo "KERNELS_KEPT: $run (running)${spare:+ and $spare (spare)}"',
].join('\n');

/** Plain results for the removal, from what the script printed. */
export const OLD_KERNELS_NOTES = [
  { pattern: 'KERNELS_NOT_REMOVED: ([^\\n]+)', level: 'attention' as const, message: 'Nothing was removed: $1. Remove old kernels by hand if that is intended.' },
  { pattern: 'KERNELS_RUNNING_UNLISTED: (\\S+)', level: 'info' as const, message: 'The running kernel ($1) is not one of the installed kernel packages, so nothing was removed, to be safe.' },
  { pattern: 'KERNELS_UNSUPPORTED', level: 'info' as const, message: 'This system looks after its own old kernels, so MendKit removed nothing.' },
  { pattern: 'KERNELS_NONE_OLD', level: 'good' as const, message: 'Only the running kernel and one spare are installed, so there was nothing to remove.' },
  { pattern: 'KERNELS_REMOVED: ([^\\n]+)[\\s\\S]*KERNELS_KEPT: ([^\\n]+)', level: 'good' as const, message: 'Removed the old kernels $1. Kept $2.' },
];

export interface KernelPlan {
  running: string | null;
  spare: string | null;
  old: string[];
  /** Why nothing can be removed, when that is so. */
  none?: 'unsupported' | 'unlisted' | 'none-old';
}

/** Reads what `OLD_KERNELS_SCRIPT --list` printed. */
export function parseKernelPlan(out: string): KernelPlan {
  const one = (k: string) => new RegExp(`^${k}: (.+)$`, 'm').exec(out)?.[1].trim() ?? null;
  const old = (one('KERNELS_OLD') ?? '').split(/\s+/).filter(Boolean);
  const none = /KERNELS_UNSUPPORTED/.test(out) ? 'unsupported' : /KERNELS_RUNNING_UNLISTED/.test(out) ? 'unlisted' : /KERNELS_NONE_OLD/.test(out) ? 'none-old' : undefined;
  return { running: one('KERNEL_RUNNING') ?? one('KERNELS_RUNNING_UNLISTED'), spare: one('KERNEL_SPARE'), old, ...(none ? { none } : {}) };
}
