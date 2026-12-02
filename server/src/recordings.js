// How long call recordings are kept (Settings > General > Call recordings):
//   keep  never delete
//   days  delete recordings older than `days`
//   size  rolling: keep recordings under `maxGB`, deleting the oldest first
// A protected recording (calls.recording_protected) is never deleted automatically. Only the audio is
// deleted; the call stays in Call History with its transcript, marked recording_deleted_at.
// Only recordings of finished calls (ones with a calls row) are ever deleted, so a call in progress is safe.
//
// Transcripts: made when someone clicks Transcribe, and (if turned on) for every recording still without one
// during an overnight window (nightly.start to nightly.end, PBX time), when nobody's calling.
import { readdir, stat, unlink, statfs } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { q, one, getSetting, setSetting, pbxTimeZone } from './db.js';
import { RECORDINGS } from './asterisk/ivr.js';
import { transcribe, sttSettings, sttAvailable } from './stt.js';
import { publish } from './events.js';
import { formatNumber } from './notify/email.js';
import { activeCalls } from './calltracker.js';

export const RECORDING_MODES = ['keep', 'days', 'size'];
const GB = 1024 ** 3;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function recordingSettings() {
  const s = await getSetting('recordings');
  const n = s.nightly || {};
  return {
    mode: RECORDING_MODES.includes(s.mode) ? s.mode : 'keep',
    days: Math.max(1, Math.round(Number(s.days) || 90)),
    maxGB: Math.max(0.1, Number(s.maxGB) || 20),
    nightly: { enabled: !!n.enabled, start: HHMM.test(n.start) ? n.start : '23:00', end: HHMM.test(n.end) ? n.end : '06:00' },
  };
}
export const validTime = (t) => HHMM.test(String(t || ''));

// ---- transcripts ------------------------------------------------------------------------------------
// A call's recording files: { split: { in, out } } (caller in, our side out), { mixed } (older recordings),
// or {} when the audio is gone.
const hasAudio = async (f) => !!(await stat(f).catch(() => null))?.size;
export async function recordingAudio(c) {
  const file = recordingFile(c.path);
  if (!/^[\d.]+$/.test(file || '')) return {};
  const base = `${RECORDINGS}/${file}`;
  if (await hasAudio(`${base}-in.wav`) && await hasAudio(`${base}-out.wav`)) return { split: { in: `${base}-in.wav`, out: `${base}-out.wav` } };
  if (await hasAudio(`${base}.wav`)) return { mixed: `${base}.wav` };
  return {};
}

// The recording as MP3: both sides mixed as the conversation sounded, or one side of a two-sided recording
// (side 'caller' or 'answer'; null when the recording has only one mixed track).
const ffmpegMp3 = (inputs, filter) => new Promise((resolve, reject) => {
  const args = ['-loglevel', 'error', ...inputs.flatMap((f) => ['-i', f]), ...(filter ? ['-filter_complex', filter] : []), '-ac', '1', '-f', 'mp3', '-b:a', '48k', '-'];
  const p = spawn('ffmpeg', args);
  const chunks = [];
  let err = '';
  p.stdout.on('data', (d) => chunks.push(d));
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', reject);
  p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg exit ${code}: ${err.trim().slice(-300)}`))));
});
export async function recordingMp3({ split, mixed }, side) {
  if (side) return split ? ffmpegMp3([side === 'caller' ? split.in : split.out]) : null;
  if (split) return ffmpegMp3([split.in, split.out], 'amix=inputs=2:duration=longest:normalize=0');
  return mixed ? ffmpegMp3([mixed]) : null;
}

// The transcript as an API/PDF consumer wants it: turns with each speaker's name, or plain text.
export async function transcriptOf(c) {
  const turns = c.transcript_segments;
  let names = null;
  if (turns?.length) {
    const u = c.answered_by ? await one('SELECT first_name, last_name FROM users WHERE extension=$1', [c.answered_by]) : null;
    names = { caller: c.from_num ? formatNumber(c.from_num) : 'Caller', answer: u ? `${u.first_name} ${u.last_name}`.trim() : 'Answered' };
  }
  return {
    status: c.transcript_status || 'none', // none | pending | done | failed
    text: c.transcript ?? null,
    turns: turns?.length ? turns.map((t) => ({ speaker: t.who, name: names[t.who], start: t.start, end: t.end, text: t.text })) : null,
  };
}

// A split recording's transcript: each side transcribed on its own, then put back in time order, with a
// side's back-to-back segments joined into one turn. who: 'caller' | 'answer'.
async function transcribeSplit(split, model, timeout) {
  const turns = [];
  const segs = [
    ...(await transcribe(split.in, model, timeout, true)).map((s) => ({ ...s, who: 'caller' })),
    ...(await transcribe(split.out, model, timeout, true)).map((s) => ({ ...s, who: 'answer' })),
  ].sort((a, b) => a.start - b.start);
  for (const s of segs) {
    const last = turns[turns.length - 1];
    if (last && last.who === s.who) { last.text += ` ${s.text}`; last.end = s.end; } else turns.push({ who: s.who, start: s.start, end: s.end, text: s.text });
  }
  return turns;
}

// Transcribes one call (a calls row) and stores the result; resolves true if it worked. Queued behind any
// other transcription (one at a time, at the lowest CPU priority).
export async function transcribeCall(c, audio) {
  const { split, mixed } = audio || await recordingAudio(c);
  await q(`UPDATE calls SET transcript_status='pending' WHERE id=$1`, [c.id]);
  const { model } = await sttSettings();
  // Roughly real time on a small CPU at worst, plus room for waiting behind other transcriptions.
  const timeout = Math.min(90, 5 + 2 * Math.ceil((c.talk_seconds || c.duration || 0) / 60)) * 60 * 1000;
  try {
    if (!split && !mixed) throw new Error('the recording is gone');
    let text;
    let turns = null;
    if (split) {
      turns = await transcribeSplit(split, model, timeout);
      // The plain text (webhooks, search) names each side: the caller by number (the caller ID name is often
      // a flow's tag like "Service:"), and whoever answered.
      const u = c.answered_by ? await one('SELECT first_name, last_name FROM users WHERE extension=$1', [c.answered_by]) : null;
      const names = { caller: c.from_num ? formatNumber(c.from_num) : 'Caller', answer: u ? `${u.first_name} ${u.last_name}`.trim() : 'Answered' };
      text = turns.map((t) => `${names[t.who]}: ${t.text}`).join('\n');
    } else text = await transcribe(mixed, model, timeout);
    await q(`UPDATE calls SET transcript=$2, transcript_segments=$3, transcript_status='done' WHERE id=$1`, [c.id, text, turns && JSON.stringify(turns)]);
    publish('call.transcribed', { id: c.id, transcript: text, segments: turns });
    return true;
  } catch (e) {
    console.error('call transcription', c.id, e.message);
    await q(`UPDATE calls SET transcript_status='failed' WHERE id=$1`, [c.id]);
    publish('call.transcribed', { id: c.id, transcript: null, error: 'Transcription failed' });
    return false;
  }
}

// ---- overnight transcription ------------------------------------------------------------------------
// Recordings never transcribed (not ones that failed: those wait for someone to click Try again).
const WAITING = `status='answered' AND transcript_status IS NULL`;
const minutesOf = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
// Whether the PBX-local time is inside [start, end); a window like 23:00–06:00 runs past midnight.
export async function inNightWindow(n, now = new Date()) {
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: await pbxTimeZone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(now).split(':').map(Number);
  const t = h * 60 + m;
  const s = minutesOf(n.start);
  const e = minutesOf(n.end);
  return s < e ? t >= s && t < e : t >= s || t < e;
}

let nightRunning = false;
// Works through the waiting recordings, newest first, one at a time, while the window is open. Stops (and
// tries again on the next tick) when a call starts, so transcription never competes with a live call.
export async function nightlyTranscribe() {
  if (nightRunning || !sttAvailable()) return null;
  nightRunning = true;
  let done = 0;
  let failed = 0;
  let stopped = 'finished';
  try {
    for (;;) {
      const { nightly } = await recordingSettings();
      if (!nightly.enabled || !(await inNightWindow(nightly))) { stopped = 'window closed'; break; }
      if (activeCalls().length) { stopped = 'call in progress'; break; }
      const c = await one(`SELECT * FROM calls WHERE ${HAS_RECORDING} AND ${WAITING} ORDER BY started_at DESC LIMIT 1`);
      if (!c) break;
      if (await transcribeCall(c)) done++; else failed++;
    }
  } finally { nightRunning = false; }
  if (done || failed) {
    console.log(`overnight transcription: ${done} done, ${failed} failed (${stopped})`);
    await setSetting('recordingsNightlyRun', { at: new Date().toISOString(), done, failed, stopped });
  }
  return { done, failed, stopped };
}

// A recording's files: two sides (-in, -out) for new ones, one mixed file for older ones.
const filesOf = (file) => [`${RECORDINGS}/${file}-in.wav`, `${RECORDINGS}/${file}-out.wav`, `${RECORDINGS}/${file}.wav`];
const recordingFile = (path) => (path || []).find((s) => s.step === 'recording')?.file;
const HAS_RECORDING = `path @> '[{"step":"recording"}]'::jsonb AND recording_deleted_at IS NULL`;

async function sizeOfDir() {
  let bytes = 0;
  for (const f of await readdir(RECORDINGS).catch(() => [])) bytes += (await stat(`${RECORDINGS}/${f}`).catch(() => ({ size: 0 }))).size;
  return bytes;
}

// Deletes one call's recording files and marks it; returns the bytes freed.
async function deleteRecording(c) {
  let freed = 0;
  const file = recordingFile(c.path);
  if (/^[\d.]+$/.test(file || '')) {
    for (const f of filesOf(file)) {
      const st = await stat(f).catch(() => null);
      if (st && await unlink(f).then(() => true).catch(() => false)) freed += st.size;
    }
  }
  await q('UPDATE calls SET recording_deleted_at=now() WHERE id=$1', [c.id]);
  return freed;
}

// For the settings card: what's stored now and how much room the disk has.
export async function recordingUsage() {
  const [used, counts, fs, lastRun] = await Promise.all([
    sizeOfDir(),
    q(`SELECT count(*)::int n, count(*) FILTER (WHERE recording_protected)::int protected, min(started_at) oldest,
      count(*) FILTER (WHERE ${WAITING})::int waiting FROM calls WHERE ${HAS_RECORDING}`),
    statfs(RECORDINGS).catch(() => null),
    getSetting('recordingsNightlyRun'),
  ]);
  return {
    usedBytes: used, count: counts[0].n, protectedCount: counts[0].protected, oldest: counts[0].oldest,
    untranscribed: counts[0].waiting, lastNightlyRun: lastRun.at ? lastRun : null, sttAvailable: sttAvailable(),
    diskFreeBytes: fs ? fs.bavail * fs.bsize : null, diskTotalBytes: fs ? fs.blocks * fs.bsize : null,
  };
}

let running = false;
export async function cleanupRecordings() {
  if (running) return { deleted: 0 };
  running = true;
  try {
    const s = await recordingSettings();
    let deleted = 0;
    let freed = 0;
    if (s.mode === 'days') {
      const rows = await q(`SELECT id, path FROM calls WHERE ${HAS_RECORDING} AND NOT recording_protected
        AND started_at < now() - make_interval(days => $1) ORDER BY started_at LIMIT 5000`, [s.days]);
      for (const c of rows) { freed += await deleteRecording(c); deleted++; }
    } else if (s.mode === 'size') {
      // Everything in the folder counts (protected recordings and calls in progress too); only finished,
      // unprotected recordings are deleted, oldest first, until the total fits.
      let total = await sizeOfDir();
      const limit = s.maxGB * GB;
      if (total > limit) {
        const rows = await q(`SELECT id, path FROM calls WHERE ${HAS_RECORDING} AND NOT recording_protected ORDER BY started_at LIMIT 5000`);
        for (const c of rows) {
          if (total <= limit) break;
          const f = await deleteRecording(c);
          total -= f; freed += f; deleted++;
        }
      }
    }
    if (deleted) console.log(`call recordings: deleted ${deleted} (${(freed / 1048576).toFixed(1)} MB) under the "${s.mode}" setting`);
    return { deleted, freed };
  } finally { running = false; }
}

export function startRecordingCleanup() {
  const tick = () => cleanupRecordings().catch((e) => console.error('call recordings cleanup', e.message));
  setTimeout(tick, 60 * 1000).unref();
  setInterval(tick, 15 * 60 * 1000).unref();
  // Overnight transcription: checked every 5 minutes, so it starts within 5 minutes of the window opening
  // (or of the last call ending) and starts nothing new once the window closes.
  const night = () => nightlyTranscribe().catch((e) => console.error('overnight transcription', e.message));
  setInterval(night, 5 * 60 * 1000).unref();
}
