/**
 * Gives students imported with a placeholder roll number ("AUTO-<time>-<row>")
 * a class roll number instead, by the rule the importer now uses: the next
 * number after the highest numeric roll in their section, two digits wide
 * (01, 02, 03 …). Roll numbers are unique per section, so every class starts
 * its own run. Students are numbered in the order they were imported.
 *
 * Prints the plan and changes nothing unless --apply is given.
 *
 * Run: node scripts/renumber-auto-rolls.js [--apply] [--school <schoolId>]   (from backend/)
 */
const path = require('path');
const { PrismaClient } = require(path.join(__dirname, '..', 'node_modules', '@prisma/client'));

const db = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const schoolArg = process.argv.indexOf('--school');
const ONLY_SCHOOL = schoolArg > -1 ? process.argv[schoolArg + 1] : null;

const AUTO = /^AUTO-(\d+)-(\d+)$/;
const formatRoll = (n) => String(n).padStart(2, '0');

async function main() {
  const autos = (await db.student.findMany({
    where: { rollNumber: { startsWith: 'AUTO-' }, ...(ONLY_SCHOOL ? { schoolId: ONLY_SCHOOL } : {}) },
    select: {
      id: true, schoolId: true, sectionId: true, rollNumber: true, createdAt: true,
      user: { select: { firstName: true, lastName: true } },
      section: { select: { name: true, class: { select: { name: true } } } },
    },
  })).filter((s) => AUTO.test(s.rollNumber));
  if (!autos.length) {
    console.log('No AUTO- roll numbers found.');
    return;
  }

  // Highest numeric roll per section, over every student already in it.
  const sectionIds = [...new Set(autos.map((s) => s.sectionId))];
  const top = new Map();
  for (const s of await db.student.findMany({ where: { sectionId: { in: sectionIds } }, select: { sectionId: true, rollNumber: true } })) {
    if (/^\d+$/.test(s.rollNumber)) top.set(s.sectionId, Math.max(top.get(s.sectionId) ?? 0, Number(s.rollNumber)));
  }
  const next = (sectionId) => {
    const n = (top.get(sectionId) ?? 0) + 1;
    top.set(sectionId, n);
    return formatRoll(n);
  };

  // Import order: the timestamp, then the sheet row, both carried in the placeholder.
  const key = (s) => s.rollNumber.match(AUTO).slice(1).map(Number);
  autos.sort((a, b) => {
    const [at, ar] = key(a);
    const [bt, br] = key(b);
    return a.schoolId.localeCompare(b.schoolId) || at - bt || ar - br || a.createdAt - b.createdAt;
  });
  const plan = autos.map((s) => ({ s, to: next(s.sectionId) }));

  const schools = new Map();
  for (const p of plan) {
    if (!schools.has(p.s.schoolId)) schools.set(p.s.schoolId, []);
    schools.get(p.s.schoolId).push(p);
  }
  for (const [schoolId, rows] of schools) {
    const school = await db.school.findUnique({ where: { id: schoolId }, select: { name: true } });
    console.log(`\n${school?.name ?? schoolId} (${schoolId}): ${rows.length} student(s)`);
    for (const { s, to } of rows) {
      const name = `${s.user?.firstName ?? ''} ${s.user?.lastName ?? ''}`.trim();
      console.log(`  ${s.section?.class?.name ?? '?'}-${s.section?.name ?? '?'}\t${s.rollNumber} -> ${to}\t${name}`);
    }
    if (APPLY) {
      await db.$transaction(rows.map(({ s, to }) => db.student.update({ where: { id: s.id }, data: { rollNumber: to } })));
      console.log('  applied');
    }
  }
  console.log(`\n${plan.length} student(s) ${APPLY ? 'renumbered' : 'would be renumbered (dry run; add --apply to write)'}.`);
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
