/**
 * One "computer" using the shop job queue, for the tests: run two of these at once against the same folder.
 *   node dist/scripts/benchshop-queue-worker.js <folder> <machine> notes <jobId> <count> <field> <value>
 *       adds <count> notes, each saved from the version read at the start (so every save after the first has
 *       to merge in the other computer's work), and sets one field once.
 *   node dist/scripts/benchshop-queue-worker.js <folder> <machine> create <count>
 *       checks in <count> jobs as fast as it can.
 * Prints one JSON line with what it did.
 */
import { cleanJob, JobQueue } from '../engine/shopqueue';

async function main(): Promise<void> {
  const [folder, machine, mode, a, b, field, value] = process.argv.slice(2);
  const q = new JobQueue(folder, machine, { lockWaitMs: 60000 });
  if (mode === 'create') {
    const numbers: number[] = [];
    for (let i = 0; i < Number(a); i++) numbers.push((await q.create({ customer: { name: `${machine} customer ${i}`, phone: '', email: '' } }, machine)).number);
    console.log(JSON.stringify({ machine, numbers }));
    return;
  }
  const base = q.read(a);
  if (!base) throw new Error('job not found');
  const mine = cleanJob(base);
  let merged = 0;
  for (let i = 0; i < Number(b); i++) {
    mine.notes.push({ id: crypto.randomUUID(), at: new Date().toISOString(), by: machine, text: `${machine} note ${i}` });
    if (i === 0 && field === 'phone') mine.customer.phone = value;
    if (i === 0 && field === 'problem') mine.problem = value;
    const r = await q.save(base, mine, machine);
    if (r.conflicts.length) throw new Error(`unexpected conflict on ${r.conflicts.map((c) => c.field).join(', ')}`);
    if (r.merged) merged++;
  }
  console.log(JSON.stringify({ machine, saves: Number(b), merged }));
}

main().catch((e) => {
  console.error(String(e?.stack ?? e));
  process.exit(1);
});
