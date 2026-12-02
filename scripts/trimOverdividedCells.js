import mongoose from 'mongoose';
import 'dotenv/config';
import { dbConnect } from '../lib/db.js';
import Cell from '../models/Cell.js';
import Consolidation from '../models/Consolidation.js';

// Trims transparent (not yet evolved) consolidations that kept dividing past the
// evolution threshold after the entity cap was reached.
//
// Keeps the KEEP lowest cellIds (always including the origin cell) and deletes the rest.
// Dry run by default; pass --apply to actually delete.
//
//   node scripts/trimOverdividedCells.js            # preview
//   node scripts/trimOverdividedCells.js --apply    # delete
//
// KEEP defaults to 50 (the evolution threshold); override with MAX_CELLS_PER_CONSOLIDATION.

const APPLY = process.argv.includes('--apply');
const KEEP = parseInt(process.env.MAX_CELLS_PER_CONSOLIDATION, 10) || 50;
const BATCH = 5000;

async function run() {
  await dbConnect();
  console.log(`${APPLY ? '🧹 APPLY' : '🔎 DRY RUN'}: keeping at most ${KEEP} cells per transparent consolidation`);

  const oversized = await Cell.aggregate([
    { $match: { consolidationId: { $ne: null } } },
    { $group: { _id: '$consolidationId', n: { $sum: 1 } } },
    { $match: { n: { $gt: KEEP } } },
    { $lookup: { from: 'consolidations', localField: '_id', foreignField: '_id', as: 'c' } },
    { $match: { 'c.state': 'transparent' } },
    { $sort: { n: -1 } },
  ]);

  if (oversized.length === 0) {
    console.log('Nothing to trim.');
    return;
  }

  let totalDelete = 0;
  for (const { _id: consId, n, c } of oversized) {
    const cons = c[0];
    const cells = await Cell.find({ consolidationId: consId }, { _id: 1, cellId: 1 })
      .sort({ cellId: 1, _id: 1 })
      .lean();

    // Origin cell is always kept; fill the rest with the lowest cellIds.
    const originId = cons.originCellId ? String(cons.originCellId) : null;
    const keep = [];
    const origin = originId && cells.find((x) => String(x._id) === originId);
    if (origin) keep.push(origin);
    for (const x of cells) {
      if (keep.length >= KEEP) break;
      if (x !== origin) keep.push(x);
    }
    const keepSet = new Set(keep.map((x) => String(x._id)));
    const toDelete = cells.filter((x) => !keepSet.has(String(x._id))).map((x) => x._id);
    totalDelete += toDelete.length;

    console.log(`  Consolidation ${cons.consolidationId}: ${n} cells → keep ${keep.length}, delete ${toDelete.length}`);
    if (!APPLY) continue;

    for (let i = 0; i < toDelete.length; i += BATCH) {
      await Cell.deleteMany({ _id: { $in: toDelete.slice(i, i + BATCH) } });
    }

    const keptIds = keep.map((x) => x._id);
    // Kept cells: anything mid-division (or pointing at a deleted child) goes back to normal.
    await Cell.updateMany(
      { _id: { $in: keptIds }, status: { $in: ['dividing', 'forming'] } },
      { $set: { status: 'normal' }, $unset: { resultingCellId: '', divisionStartTime: '', divisionDuration: '' } }
    );
    await Cell.updateMany(
      { _id: { $in: keptIds }, resultingCellId: { $nin: keptIds, $ne: null } },
      { $unset: { resultingCellId: '' } }
    );
    await Consolidation.updateOne({ _id: consId }, { $set: { cellIds: keptIds } });
  }

  console.log(`${APPLY ? 'Deleted' : 'Would delete'} ${totalDelete} cells across ${oversized.length} consolidations.`);
  if (APPLY) console.log('Total cells now:', await Cell.countDocuments());
}

run()
  .then(() => mongoose.disconnect())
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Trim failed:', err);
    process.exit(1);
  });
