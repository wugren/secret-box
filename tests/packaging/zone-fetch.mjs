import { appendFileSync } from 'node:fs';

globalThis.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  appendFileSync('calls.jsonl', JSON.stringify(['fetch', url, options.method, options.redirect, body.method]) + '\n');
  if (process.env.RELEASE_CASE === 'offline') throw new Error('secret-marker');
  const zone_did = process.env.RELEASE_CASE === 'wrong-zone' ? 'did:bns:other' : 'did:bns:wugren';
  return Response.json({ result: { zone_did } });
};
