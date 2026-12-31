import { MongoClient } from 'mongodb';
import { DB, STATE_DB, STATE_COLLECTIONS, SESSIONS, requireAccess } from './_auth.js';
const uri = process.env.MONGO_URI;
// Collections the dashboard's batch API (api/mongo-batch.js) serves from its in-memory copy.
// Any write to them moves _meta.dataVersion so that copy is rebuilt on the next page load
// (otherwise an Admin Panel change or Sync Users stayed invisible for up to 6 hours).
const CACHED_COLLECTIONS = new Set(['users', 'usa_ops_ops_mapping', 'usa_ops_jobs', 'usa_ops_etdeta']);
async function stampChange(db, collection) {
  if (!CACHED_COLLECTIONS.has(collection)) return;
  await db.collection('_meta').updateOne(
    { _id: 'dataVersion' }, { $set: { updatedAt: new Date() } }, { upsert: true });
}
let client;
async function getClient() {
  if (!client) { client = new MongoClient(uri); await client.connect(); }
  return client;
}
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const { action, collection, filter = {}, update, document, documents, limit = 2000, skip = 0 } = req.body;
    const c   = await getClient();
    // Only a signed-in dashboard user or the data sync script
    if (!await requireAccess(c, req, res, { allowScript: true })) return;
    // The sign-in sessions are not dashboard data: never readable or writable from here
    if (typeof collection !== 'string' || collection === SESSIONS) return res.status(403).json({ error: 'Not allowed' });
    const db  = c.db(STATE_COLLECTIONS.has(collection) ? STATE_DB : DB);
    const col = db.collection(collection);
    if (action === 'find')      { const docs = await col.find(filter).skip(skip).limit(limit).toArray(); return res.status(200).json({ documents: docs }); }
    if (action === 'findOne')   { const doc  = await col.findOne(filter); return res.status(200).json({ document: doc }); }
    if (action === 'insertOne') { const r = await col.insertOne(document); await stampChange(db, collection); return res.status(200).json({ insertedId: r.insertedId }); }
    if (action === 'updateOne') { const r = await col.updateOne(filter, update, { upsert: true }); await stampChange(db, collection); return res.status(200).json({ result: r }); }
    if (action === 'bulkWrite') {
      const ops = documents.map(d => ({ updateOne: { filter: { shipmentId: d.shipmentId }, update: { $set: d }, upsert: true } }));
      const r   = await col.bulkWrite(ops, { ordered: false });
      await stampChange(db, collection);
      return res.status(200).json({ result: r });
    }
    if (action === 'deleteOne') {
      // Only used to remove a user; an empty filter would delete an arbitrary record
      if (collection !== 'users' || typeof filter.email !== 'string' || !filter.email) return res.status(400).json({ error: 'deleteOne needs a user email' });
      const r = await col.deleteOne({ email: filter.email });
      await stampChange(db, collection);
      return res.status(200).json({ result: r });
    }
    if (action === 'deleteMany') { const r = await col.deleteMany(filter); await stampChange(db, collection); return res.status(200).json({ result: r }); }
    if (action === 'countDocuments') { const n = await col.countDocuments(filter); return res.status(200).json({ count: n }); }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: e.message });
  }
}
