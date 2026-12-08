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
import { readdir, stat, unlink, statfs, rename, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { join } from 'node:path';
import { q, one, getSetting, setSetting, pbxTimeZone } from './db.js';
import { RECORDINGS } from './asterisk/ivr.js';
import { transcribe, sttSettings, sttAvailable } from './stt.js';
import { publish, bus } from './events.js';
import { formatNumber } from './notify/email.js';
import { activeCalls } from './calltracker.js';

export const RECORDING_MODES = ['keep', 'days', 'size'];
export const TRANSCRIPTION_STYLES = ['simple', 'detailed'];
const GB = 1024 ** 3;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export async function recordingSettings() {
  const s = await getSetting('recordings');
  const n = s.nightly || {};
  return {
    mode: RECORDING_MODES.includes(s.mode) ? s.mode : 'keep',
    days: Math.max(1, Math.round(Number(s.days) || 90)),
    maxGB: Math.max(0.1, Number(s.maxGB) || 20),
    // simple: one mixed track, transcribed as one block of text. detailed: each side recorded on its own, so
    // transcripts are split by speaker; twice the space until transcribed.
    transcription: TRANSCRIPTION_STYLES.includes(s.transcription) ? s.transcription : 'detailed',
    nightly: { enabled: !!n.enabled, start: HHMM.test(n.start) ? n.start : '23:00', end: HHMM.test(n.end) ? n.end : '06:00' },
  };
}
export const validTime = (t) => HHMM.test(String(t || ''));

// ---- transcripts ------------------------------------------------------------------------------------
// A call's recording files:
//   { split: { in, out } }  two WAVs, caller in, our side out, as Asterisk records them (detailed transcription)
//   { stereo }              one MP3 with the caller on the left and our side on the right: a split recording
//                           once it's transcribed (combineRecording), about an eighth of the two WAVs
//   { mixed }               one track with both sides: a WAV as Asterisk records it (simple transcription, and
//                           recordings from before 0.2.0), then a -mixed.mp3 a minute after the call
//   {}                      the audio is gone
const hasAudio = async (f) => !!(await stat(f).catch(() => null))?.size;
export async function recordingAudio(c) {
  const file = recordingFile(c.path);
  if (!/^[\d.]+$/.test(file || '')) return {};
  const base = `${RECORDINGS}/${file}`;
  if (await hasAudio(`${base}-in.wav`) && await hasAudio(`${base}-out.wav`)) return { split: { in: `${base}-in.wav`, out: `${base}-out.wav` } };
  if (await hasAudio(`${base}.mp3`)) return { stereo: `${base}.mp3` };
  if (await hasAudio(`${base}.wav`)) return { mixed: `${base}.wav` };
  if (await hasAudio(`${base}-mixed.mp3`)) return { mixed: `${base}-mixed.mp3` };
  return {};
}
export const audioPresent = (a) => !!(a && (a.split || a.stereo || a.mixed));
// Whether the caller and our side can be told apart (transcripts by speaker, ?side= downloads).
export const twoSided = (a) => !!(a && (a.split || a.stereo));

const ffmpeg = (args, nice = false) => new Promise((resolve, reject) => {
  const p = spawn('ffmpeg', ['-loglevel', 'error', ...args]);
  if (nice) { try { os.setPriority(p.pid, 19); } catch { /* runs at normal priority */ } }
  const chunks = [];
  let err = '';
  p.stdout.on('data', (d) => chunks.push(d));
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', reject);
  p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg exit ${code}: ${err.trim().slice(-300)}`))));
});
// Mono MP3 on stdout from the inputs, through an optional filter.
const ffmpegMp3 = (inputs, filter) => ffmpeg([...inputs.flatMap((f) => ['-i', f]), ...(filter ? ['-filter_complex', filter] : []), '-ac', '1', '-f', 'mp3', '-b:a', '48k', '-']);

// The recording as MP3: both sides mixed as the conversation sounded, or one side of a two-sided recording
// (side 'caller' or 'answer'; null when the recording has only one mixed track).
export async function recordingMp3({ split, stereo, mixed }, side) {
  if (side) {
    if (split) return ffmpegMp3([side === 'caller' ? split.in : split.out]);
    return stereo ? ffmpegMp3([stereo], `pan=mono|c0=${side === 'caller' ? 'c0' : 'c1'}`) : null;
  }
  if (split) return ffmpegMp3([split.in, split.out], 'amix=inputs=2:duration=longest:normalize=0');
  if (stereo) return ffmpegMp3([stereo], 'pan=mono|c0=c0+c1');
  return mixed ? ffmpegMp3([mixed]) : null;
}

// One thing at a time per call: combining its files and transcribing it never overlap, so a transcription
// never reads WAVs that are being replaced.
const locks = new Map();
function locked(id, fn) {
  const next = (locks.get(id) || Promise.resolve()).then(fn, fn);
  const tail = next.catch(() => {});
  locks.set(id, tail);
  tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
  return next;
}

// Shrinks a finished call's recording to MP3. Resolves to the bytes saved.
//   Two WAVs (detailed transcription): combined into one stereo MP3 (caller left, our side right) once the call
//     is transcribed, about an eighth of the space; it can still be played, split by side and transcribed by
//     speaker again. Until then the two WAVs stay as recorded.
//   One mixed WAV (simple transcription): converted to a mono MP3 about a minute after the call ends, once
//     Asterisk has closed the file.
// The WAVs are deleted only once the MP3 is written in full.
export const combineRecording = (c) => locked(c.id, () => combineNow(c));
async function combineNow(c, { transcribed = c.transcript_status === 'done' } = {}) {
  // An unanswered call's recording files are empty (recording starts at the answer): nothing to combine.
  if (c.status !== 'answered') return 0;
  const { split, mixed } = await recordingAudio(c);
  let mp3;
  let args;
  let from;
  if (split && transcribed) {
    mp3 = split.in.replace(/-in\.wav$/, '.mp3');
    from = [split.in, split.out];
    // Each side panned to its own channel, then added; duration=longest keeps the longer side whole.
    args = ['-i', split.in, '-i', split.out, '-filter_complex',
      '[0:a]pan=stereo|c0=c0|c1=0*c0[l];[1:a]pan=stereo|c0=0*c0|c1=c0[r];[l][r]amix=inputs=2:duration=longest:normalize=0',
      '-ac', '2', '-b:a', '64k'];
  } else if (mixed?.endsWith('.wav')) {
    mp3 = mixed.replace(/\.wav$/, '-mixed.mp3');
    from = [mixed];
    args = ['-i', mixed, '-ac', '1', '-b:a', '32k'];
  } else return 0;
  const tmp = `${mp3}.part`;
  try {
    await ffmpeg(['-y', ...args, '-f', 'mp3', tmp], true);
    if (!(await stat(tmp).catch(() => null))?.size) throw new Error('the MP3 came out empty');
    await rename(tmp, mp3);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    console.error('combine recording', c.id, e.message);
    return 0;
  }
  let saved = -(await stat(mp3)).size;
  for (const f of from) {
    const st = await stat(f).catch(() => null);
    if (st && await unlink(f).then(() => true).catch(() => false)) saved += st.size;
  }
  return saved;
}

// A stereo recording's two sides as temporary WAVs, for transcribing by speaker; fn gets { in, out } and the
// files are removed afterwards.
async function withSides(stereo, fn) {
  const dir = await mkdtemp(join(os.tmpdir(), 'asterfi-rec-'));
  const sides = { in: join(dir, 'in.wav'), out: join(dir, 'out.wav') };
  try {
    await ffmpeg(['-i', stereo, '-filter_complex', '[0:a]channelsplit=channel_layout=stereo[l][r]',
      '-map', '[l]', '-ar', '16000', sides.in, '-map', '[r]', '-ar', '16000', sides.out], true);
    return await fn(sides);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// Seconds from the start of the call to the start of its recording (recording starts once it's answered).
export const recordingOffset = (c) => (c.answered_at && c.started_at
  ? Math.max(0, Math.round((new Date(c.answered_at) - new Date(c.started_at)) / 1000)) : 0);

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
    // Turn times count from the start of the recording, which begins when the call is answered; add this to
    // put them on the call's own clock (the timeline's).
    recordingOffset: recordingOffset(c),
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
export async function transcribeCall(c) {
  await q(`UPDATE calls SET transcript_status='pending' WHERE id=$1`, [c.id]);
  return locked(c.id, () => transcribeNow(c));
}
async function transcribeNow(c) {
  // Read the files only now: they may have been combined while this waited.
  const { split, stereo, mixed } = await recordingAudio(c);
  const { model } = await sttSettings();
  // Roughly real time on a small CPU at worst, plus room for waiting behind other transcriptions.
  const timeout = Math.min(90, 5 + 2 * Math.ceil((c.talk_seconds || c.duration || 0) / 60)) * 60 * 1000;
  try {
    if (!split && !stereo && !mixed) throw new Error('the recording is gone');
    let text;
    let turns = null;
    if (split || stereo) {
      turns = split ? await transcribeSplit(split, model, timeout) : await withSides(stereo, (s) => transcribeSplit(s, model, timeout));
      // The plain text (webhooks, search) names each side: the caller by number (the caller ID name is often
      // a flow's tag like "Service:"), and whoever answered.
      const u = c.answered_by ? await one('SELECT first_name, last_name FROM users WHERE extension=$1', [c.answered_by]) : null;
      const names = { caller: c.from_num ? formatNumber(c.from_num) : 'Caller', answer: u ? `${u.first_name} ${u.last_name}`.trim() : 'Answered' };
      text = turns.map((t) => `${names[t.who]}: ${t.text}`).join('\n');
    } else text = await transcribe(mixed, model, timeout);
    await q(`UPDATE calls SET transcript=$2, transcript_segments=$3, transcript_status='done' WHERE id=$1`, [c.id, text, turns && JSON.stringify(turns)]);
    publish('call.transcribed', { id: c.id, transcript: text, segments: turns });
    // Transcribed, so a two-WAV recording can become one MP3 now.
    if (split) await combineNow(c, { transcribed: true });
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
const filesOf = (file) => ['-in.wav', '-out.wav', '.mp3', '.wav', '-mixed.mp3'].map((x) => `${RECORDINGS}/${file}${x}`);

// Finished calls' recordings still in WAVs that can shrink now (transcribed two-WAV ones, and mixed ones missed
// while AsterFi was restarting or whose conversion failed): a few at a time on the cleanup tick, never while a
// call is in progress.
async function combineFinished() {
  let saved = 0;
  const rows = await q(`SELECT id, path, status, transcript_status FROM calls WHERE ${HAS_RECORDING} AND status='answered' AND ended_at < now() - interval '2 minutes'
    AND transcript_status IS DISTINCT FROM 'pending' ORDER BY started_at DESC LIMIT 500`);
  let n = 0;
  for (const c of rows) {
    if (n >= 20 || activeCalls().length) break;
    const a = await recordingAudio(c);
    if (!(a.split && c.transcript_status === 'done') && !a.mixed?.endsWith('.wav')) continue;
    saved += await combineRecording(c);
    n++;
  }
  if (n) console.log(`call recordings: combined ${n} recordings into MP3 (${(saved / 1048576).toFixed(1)} MB saved)`);
}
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
  // A mixed recording becomes an MP3 a minute after the call ends (Asterisk closes the file at hangup); a
  // two-WAV one waits for its transcript.
  bus.on('event', (ev) => {
    if (ev.event !== 'call.ended' || !recordingFile(ev.data?.path)) return;
    setTimeout(() => one('SELECT id, path, status, transcript_status FROM calls WHERE id=$1', [ev.data.id])
      .then((c) => c && combineRecording(c)).catch((e) => console.error('combine recording', ev.data.id, e.message)), 60 * 1000).unref();
  });
  const tick = () => combineFinished().catch((e) => console.error('combine recordings', e.message))
    .then(() => cleanupRecordings()).catch((e) => console.error('call recordings cleanup', e.message));
  setTimeout(tick, 60 * 1000).unref();
  setInterval(tick, 15 * 60 * 1000).unref();
  // Overnight transcription: checked every 5 minutes, so it starts within 5 minutes of the window opening
  // (or of the last call ending) and starts nothing new once the window closes.
  const night = () => nightlyTranscribe().catch((e) => console.error('overnight transcription', e.message));
  setInterval(night, 5 * 60 * 1000).unref();
}
