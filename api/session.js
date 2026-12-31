// POST /api/session
//   { credential }        Google sign-in: checks it and starts a 12-hour session
//   { action: 'check' }   who is signed in (page reload)
//   { action: 'extend' }  a fresh 12 hours
//   { action: 'logout' }  ends the session
// Answers { user } | 401 not signed in | 403 signed in with Google, but not an active dashboard user
import { MongoClient } from 'mongodb';
import { DB, googleEmail, startSession, sessionUser, extendSession, endSession } from './_auth.js';

const uri = process.env.MONGO_URI;

let client;
async function getClient() {
  if (!client) {
    client = new MongoClient(uri, { maxPoolSize: 2 });
    await client.connect();
  }
  return client;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  try {
    const { credential, action } = req.body || {};
    const c = await getClient();

    if (credential) {
      const email = await googleEmail(credential);
      if (!email) return res.status(401).json({ error: 'Google sign-in could not be verified' });
      const user = await c.db(DB).collection('users').findOne({ email, active: true });
      if (!user) return res.status(403).json({ error: 'Not authorised', email });
      await startSession(c, res, email);
      return res.status(200).json({ user });
    }
    if (action === 'logout') {
      await endSession(c, req, res);
      return res.status(200).json({ ok: true });
    }
    if (action === 'check' || action === 'extend') {
      const user = await sessionUser(c, req);
      if (!user) return res.status(401).json({ error: 'Sign-in required' });
      if (action === 'extend') await extendSession(c, req, res);
      return res.status(200).json({ user });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error('[session]', err.message);
    return res.status(500).json({ error: 'Something went wrong' });
  }
}
