// Public REST API for integrations. Auth: "Authorization: Bearer afk_...". Reads, plus click-to-call.
import { q, one } from '../db.js';
import { apiKeyValid } from '../auth.js';
import { activeCalls } from '../calltracker.js';
import { listMessages } from '../voicemail.js';
import { digits, extSafe } from '../asterisk/dest.js';
import { clickToCall } from '../clicktocall.js';
import { recordingAudio, recordingMp3, transcriptOf, transcribeCall } from '../recordings.js';
import { transcriptPdf, transcriptFilename } from '../transcriptpdf.js';
import { sttSettings } from '../stt.js';

const userOut = (u) => ({
  id: u.id, extension: u.extension, firstName: u.first_name, lastName: u.last_name,
  name: `${u.first_name} ${u.last_name}`.trim(), email: u.email,
});
const callOut = (c) => ({
  id: c.id, direction: c.direction, from: c.from_num, fromName: c.from_name, to: c.to_num, did: c.did,
  answeredBy: c.answered_by, status: c.status, startedAt: c.started_at, answeredAt: c.answered_at,
  endedAt: c.ended_at, duration: c.duration, talkSeconds: c.talk_seconds, missedExtensions: c.missed_exts,
  ...recordingOut(c),
});
// Whether a call was recorded, and the state of its recording and transcript.
const isRecorded = (c) => c.status === 'answered' && (c.path || []).some((s) => s.step === 'recording');
const recordingOut = (c) => (isRecorded(c)
  ? { recorded: true, recordingAvailable: !c.recording_deleted_at, recordingDeletedAt: c.recording_deleted_at, recordingProtected: c.recording_protected, transcriptStatus: c.transcript_status || 'none' }
  : { recorded: false });

export default async function v1Routes(app, { ami }) {
  app.addHook('preHandler', async (req, reply) => {
    const key = await apiKeyValid(req.headers.authorization);
    if (!key) return reply.code(401).send({ error: 'Invalid or missing API key' });
    req.apiKey = key;
  });

  app.get('/users', async () => (await q('SELECT * FROM users ORDER BY extension')).map(userOut));

  app.get('/users/:extension', async (req, reply) => {
    const u = await one('SELECT * FROM users WHERE extension=$1', [extSafe(req.params.extension)]);
    return u ? userOut(u) : reply.code(404).send({ error: 'Not found' });
  });

  // Filters: since/until (ISO), number (matches from/to), extension, status, direction, recorded=true, limit, offset.
  app.get('/calls', async (req) => {
    const { since, until, number, extension, status, direction, recorded, limit = 100, offset = 0 } = req.query;
    const where = [], p = [];
    if (recorded === 'true') where.push(`status='answered' AND path @> '[{"step":"recording"}]'::jsonb`);
    if (since) { p.push(new Date(since)); where.push(`started_at >= $${p.length}`); }
    if (until) { p.push(new Date(until)); where.push(`started_at < $${p.length}`); }
    if (number) { p.push(`%${digits(number).slice(-10)}%`); where.push(`(from_num LIKE $${p.length} OR to_num LIKE $${p.length})`); }
    if (extension) { p.push(extSafe(extension)); where.push(`(answered_by=$${p.length} OR from_num=$${p.length} OR $${p.length} = ANY(missed_exts))`); }
    if (status) { p.push(status); where.push(`status=$${p.length}`); }
    if (direction) { p.push(direction); where.push(`direction=$${p.length}`); }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await q(`SELECT * FROM calls ${w} ORDER BY started_at DESC LIMIT ${Math.min(1000, Number(limit) || 100)} OFFSET ${Number(offset) || 0}`, p);
    return rows.map(callOut);
  });

  app.get('/calls/active', async () => activeCalls());

  // Click-to-call: { extension, number }. Rings the user's phones; when they answer, AsterFi dials the number.
  // 202 with { callId } right away; GET /calls/:id finds the call once it has ended.
  app.post('/calls', async (req, reply) => {
    const { extension, number } = req.body || {};
    try {
      return reply.code(202).send(await clickToCall(ami, { extension, number }));
    } catch (e) {
      if (!e.status) throw e;
      return reply.code(e.status).send({ error: e.message });
    }
  });

  app.get('/calls/:id', async (req, reply) => {
    const c = await one('SELECT * FROM calls WHERE id=$1', [req.params.id]);
    return c ? { ...callOut(c), path: c.path } : reply.code(404).send({ error: 'Not found' });
  });

  // --- call recordings and transcripts ---
  // The call, and its recording files ({ split } or { mixed }), or a 404 reply.
  const recorded = async (req, reply, needAudio = true) => {
    const c = await one('SELECT * FROM calls WHERE id=$1', [req.params.id]);
    if (!c || !isRecorded(c)) { reply.code(404).send({ error: 'This call was not recorded' }); return null; }
    const audio = await recordingAudio(c);
    if (needAudio && !audio.split && !audio.mixed) { reply.code(404).send({ error: 'The recording has been deleted' }); return null; }
    return { c, audio };
  };
  // MP3 of the conversation. ?side=caller or ?side=answer gets one side alone (recordings made as two sides).
  app.get('/calls/:id/recording', async (req, reply) => {
    const r = await recorded(req, reply);
    if (!r) return reply;
    const side = req.query.side;
    if (side && !['caller', 'answer'].includes(side)) return reply.code(400).send({ error: 'side must be caller or answer' });
    const mp3 = await recordingMp3(r.audio, side);
    if (!mp3) return reply.code(400).send({ error: 'This recording has both sides in one track, so a side cannot be separated' });
    return reply.type('audio/mpeg').header('content-disposition', `attachment; filename="call-${r.c.id}${side ? `-${side}` : ''}.mp3"`).send(mp3);
  });
  // { status: none|pending|done|failed, text, turns: [{ speaker: caller|answer, name, start, end, text }] | null }
  app.get('/calls/:id/transcript', async (req, reply) => {
    const r = await recorded(req, reply, false);
    return r ? { callId: r.c.id, ...(await transcriptOf(r.c)) } : reply;
  });
  app.get('/calls/:id/transcript.pdf', async (req, reply) => {
    const r = await recorded(req, reply, false);
    if (!r) return reply;
    if (r.c.transcript_status !== 'done') return reply.code(409).send({ error: 'This call has not been transcribed' });
    return reply.type('application/pdf').header('content-disposition', `attachment; filename="${transcriptFilename(r.c)}"`).send(await transcriptPdf(r.c));
  });
  // Start transcribing now. 202; the call.transcribed webhook (or GET .../transcript) has the result.
  app.post('/calls/:id/transcribe', async (req, reply) => {
    const r = await recorded(req, reply);
    if (!r) return reply;
    if (!(await sttSettings()).available) return reply.code(409).send({ error: 'Transcription is not installed on this server' });
    if (r.c.transcript_status !== 'pending') {
      await q(`UPDATE calls SET transcript_status='pending' WHERE id=$1`, [r.c.id]);
      transcribeCall(r.c, r.audio).catch(() => {});
    }
    return reply.code(202).send({ callId: r.c.id, status: 'pending' });
  });

  app.get('/voicemail', async (req) => {
    const msgs = await listMessages(req.query.mailbox ? extSafe(req.query.mailbox) : undefined);
    return msgs.map(({ file, ...m }) => m);
  });
}
