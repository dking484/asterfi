import { useCallback, useEffect, useRef, useState } from 'react';
import { Phone, PhoneIncoming, PhoneOutgoing, PhoneMissed, ArrowLeftRight, Voicemail, Search, History, ChevronLeft, ChevronRight, ChevronDown, ChevronUp, FileText, ShieldCheck, Download } from 'lucide-react';
import { api, formatNumber, fmtDuration, fmtWhen, fullName } from '../api.js';
import { useLiveEvents, useToast, Empty, Seg, Drawer, Toggle } from '../components/ui.jsx';
import { useDirectory } from '../components/Destination.jsx';
import { useContactLookup, contactName, dialNumber } from './Contacts.jsx';

export function partyLabel(num, dir, findContact) {
  if (!num) return 'Unknown';
  const u = dir?.users.find((x) => x.extension === num);
  if (u) return `${fullName(u)} (${num})`;
  const g = dir?.groups.find((x) => x.extension === num);
  if (g) return g.name;
  const c = findContact?.(num);
  if (c) return `${contactName(c)} · ${formatNumber(num)}`;
  return formatNumber(num);
}

// A small circled letter beside a call's result: R for recorded, T for transcribed.
const LETTERS = { R: 'M9.5 17V7H13a2.75 2.75 0 0 1 0 5.5H9.5M12.5 12.5 15.5 17', T: 'M8 8h8M12 8v9' };
function LetterMark({ letter, color, label }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
      role="img" aria-label={label} style={{ verticalAlign: -2, marginLeft: 5 }}>
      <title>{label}</title><circle cx="12" cy="12" r="10.5" /><path d={LETTERS[letter]} />
    </svg>
  );
}

// Who the call was meant for: the group or person it was first sent to ("Service", "David King"),
// or null when that's just the number shown above it (internal calls) or nobody (outbound).
export function recipientLabel(c, dir) {
  const t = (c.path || []).find((s) => s.step === 'group' || s.step === 'user');
  const x = t && String(t.target || '').split('&')[0];
  if (!x || x === c.to_num) return null;
  const g = dir?.groups.find((y) => y.extension === x);
  if (g) return g.name;
  const u = dir?.users.find((y) => y.extension === x);
  return u ? fullName(u) : x;
}

// Who answered, as { name, sub }: sub is their extension, or "Forwarded → number" when they took it on the
// number their call forwarding sends to. A forwarded call answered before the tracker credited the user
// (answered_by empty) still shows the forwarding user.
export function answeredParty(c, dir) {
  if (c.status !== 'answered') return null;
  const steps = c.path || [];
  const ans = steps.find((s) => s.step === 'answered');
  const fwd = steps.filter((s) => s.step === 'forward');
  const ext = c.answered_by || (fwd.length === 1 ? fwd[0].from : null);
  if (!ext) return { name: 'Outside party', sub: null };
  const to = ans?.forwarded || fwd.find((f) => f.from === ext)?.to;
  const u = dir?.users.find((x) => x.extension === ext);
  return { name: u ? fullName(u) : ext, sub: to ? `Forwarded → ${formatNumber(to)}` : `Ext. ${ext}` };
}

// The number on the other end of a call, the one worth calling back: the caller on an incoming call,
// the number dialed on an outgoing one, and whichever side isn't me on an internal call.
export function otherParty(c, myExt) {
  if (c.direction === 'inbound') return c.from_num;
  if (c.direction === 'outbound') return c.to_num;
  return c.from_num === myExt ? c.to_num : c.from_num;
}
const callable = (n) => String(n || '').replace(/\D/g, '').length >= 3; // not "anonymous" or a feature code

// A number with a phone button to its left that calls it (web phone, or the user's desk phone rings first).
// Only the button calls; the number itself is plain text.
export function CallNumber({ number, children }) {
  const label = children ?? formatNumber(number);
  if (!callable(number)) return label;
  return (
    <span className="call-number">
      <button type="button" className="call-btn" title={`Call ${formatNumber(number)}`} aria-label={`Call ${formatNumber(number)}`} onClick={(e) => { e.stopPropagation(); dialNumber(number); }}>
        <Phone size={12} />
      </button>
      {label}
    </span>
  );
}

function FromCell({ c, dir, findContact, call }) {
  const contact = findContact(c.from_num);
  const named = contact || (c.from_name && c.from_name !== c.from_num);
  const main = contact ? contactName(contact) : named ? c.from_name : partyLabel(c.from_num, dir);
  if (!named) return <div>{call ? <CallNumber number={c.from_num}>{main}</CallNumber> : main}</div>;
  return <><div>{main}</div><div className="muted small">{call ? <CallNumber number={c.from_num} /> : formatNumber(c.from_num)}</div></>;
}

// Who the call was for on top (group or person), the number it came in on below; just the number otherwise.
function ToCell({ c, dir, findContact, call }) {
  const r = recipientLabel(c, dir);
  const label = partyLabel(c.to_num, dir, findContact);
  const num = call ? <CallNumber number={c.to_num}>{label}</CallNumber> : label;
  if (!r) return <div>{num}</div>;
  return <><div>{r}</div><div className="muted small">{num}</div></>;
}

function AnsweredCell({ c, dir }) {
  const a = answeredParty(c, dir);
  if (!a) return <span className="muted">—</span>;
  return <><div>{a.name}</div>{a.sub && <div className="muted small">{a.sub}</div>}</>;
}

export function CallIcon({ c }) {
  const st = c.status || (c.answeredAt ? 'answered' : 'ringing');
  if (st === 'voicemail') return <Voicemail size={16} color="var(--purple)" />;
  if (['missed', 'abandoned', 'busy'].includes(st)) return <PhoneMissed size={16} color="var(--red)" />;
  if (c.direction === 'outbound') return <PhoneOutgoing size={16} color="var(--accent)" />;
  if (c.direction === 'internal') return <ArrowLeftRight size={16} color="var(--muted)" />;
  return <PhoneIncoming size={16} color="var(--green)" />;
}

const STATUS = { answered: ['green', 'Answered'], missed: ['red', 'Missed'], abandoned: ['red', 'Caller hung up'], busy: ['amber', 'Busy'], voicemail: ['blue', 'Voicemail'], failed: ['red', 'Failed'] };
export function StatusBadge({ status }) {
  const [c, l] = STATUS[status] || ['', status];
  return <span className={`badge ${c}`}>{l}</span>;
}

// Recorded by its call flow, and someone answered (so there's a conversation to play).
const isRecorded = (c) => c.status === 'answered' && (c.path || []).some((s) => s.step === 'recording');

const PAGE = 50;
const SCOPE_KEY = 'asterfi.calls.scope';
const readScope = () => { try { return localStorage.getItem(SCOPE_KEY) || 'all'; } catch { return 'all'; } };

export default function Calls({ me, isAdmin = false }) {
  const [filter, setFilter] = useState('');
  const [scope, setScopeState] = useState(isAdmin ? readScope : 'mine');
  const setScope = (v) => { setScopeState(v); try { localStorage.setItem(SCOPE_KEY, v); } catch { /* private window */ } };
  const latest = useRef(0);
  const [direction, setDirection] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [data, setData] = useState(null);

  const load = useCallback(() => {
    const p = new URLSearchParams({ limit: PAGE, offset: page * PAGE });
    if (filter) p.set('status', filter);
    if (direction) p.set('direction', direction);
    if (search) p.set('search', search);
    if (isAdmin && scope === 'mine') p.set('mine', '1');
    const n = ++latest.current; // ignore replies that arrive after a newer request
    api.get(`/api/calls?${p}`).then((r) => { if (n === latest.current) setData(r); }).catch(() => {});
  }, [filter, direction, search, page, scope, isAdmin]);
  useEffect(() => { const t = setTimeout(load, search ? 250 : 0); return () => clearTimeout(t); }, [load]);
  useLiveEvents(load, ['call.ended', 'call.transcribed']);
  useEffect(() => setPage(0), [filter, direction, search, scope]);

  const pages = data ? Math.ceil(data.total / PAGE) : 0;
  return (
    <>
      <div className="toolbar">
        <Seg value={filter} onChange={setFilter} options={[{ value: '', label: 'All' }, { value: 'answered', label: 'Answered' }, { value: 'missed', label: 'Missed' }, { value: 'voicemail', label: 'Voicemail' }]} />
        <select value={direction} onChange={(e) => setDirection(e.target.value)} style={{ width: 150 }}>
          <option value="">All directions</option><option value="inbound">Incoming</option><option value="outbound">Outgoing</option><option value="internal">Internal</option>
        </select>
        {isAdmin && <Seg value={scope} onChange={setScope} options={[{ value: 'mine', label: 'My history' }, { value: 'all', label: 'All history' }]} />}
        <div className="spacer" />
        <div className="search"><Search size={15} /><input type="search" placeholder="Search number or name" value={search} onChange={(e) => setSearch(e.target.value)} /></div>
      </div>
      <div className="card">
        {data && data.rows.length === 0 ? <Empty icon={History} title="No calls found" /> : (
          <CallTable rows={data?.rows || []} me={me} />
        )}
      </div>
      {pages > 1 && <div className="toolbar" style={{ marginTop: 12 }}>
        <div className="spacer" /><span className="muted small">Page {page + 1} of {pages} · {data.total} calls</span>
        <button className="btn sm icon" disabled={page === 0} onClick={() => setPage(page - 1)}><ChevronLeft size={15} /></button>
        <button className="btn sm icon" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}><ChevronRight size={15} /></button>
      </div>}
    </>
  );
}

// The call list used by Call History and the Dashboard; click a row for its details.
export function CallTable({ rows, me }) {
  const dir = useDirectory();
  const findContact = useContactLookup();
  const [detail, setDetail] = useState(null);
  return (
    <>
      <div className="table-wrap"><table className="t">
        <thead><tr><th></th><th>From</th><th>To</th><th>Answered by</th><th>Result</th><th>When</th><th className="actions">Duration</th></tr></thead>
        <tbody>{rows.map((c) => {
          const party = otherParty(c, me?.extension);
          return (
          <tr key={c.id} className="clickable" onClick={() => setDetail(c)}>
            <td style={{ width: 36 }}><CallIcon c={c} /></td>
            <td><FromCell c={c} dir={dir} findContact={findContact} call={party === c.from_num} /></td>
            <td><ToCell c={c} dir={dir} findContact={findContact} call={party === c.to_num && party !== c.from_num} /></td>
            <td><AnsweredCell c={c} dir={dir} /></td>
            <td style={{ whiteSpace: 'nowrap' }}><StatusBadge status={c.status} />{isRecorded(c) && (c.recording_deleted_at
              ? <LetterMark letter="R" color="var(--muted)" label="Recording deleted" />
              : <LetterMark letter="R" color="var(--red)" label="Recorded" />)}
              {c.transcript_status === 'done' && c.transcript && <LetterMark letter="T" color="var(--accent)" label="Transcribed" />}
              {isRecorded(c) && c.recording_protected && !c.recording_deleted_at && <ShieldCheck size={13} color="var(--muted)" style={{ verticalAlign: -2, marginLeft: 4 }} aria-label="Recording protected"><title>Recording protected</title></ShieldCheck>}</td>
            <td className="muted" style={{ whiteSpace: 'nowrap' }}>{fmtWhen(c.started_at)}</td>
            <td className="num muted actions">{c.status === 'answered' ? fmtDuration(c.talk_seconds) : fmtDuration(c.duration)}</td>
          </tr>
          );
        })}</tbody>
      </table></div>
      {detail && <CallDetail c={detail} dir={dir} isAdmin={me?.role === 'admin'} party={otherParty(detail, me?.extension)} onClose={() => setDetail(null)} />}
    </>
  );
}

const QUEUE_EXIT = { TIMEOUT: 'waited the maximum time', FULL: 'queue was full', JOINEMPTY: 'nobody was signed in', LEAVEEMPTY: 'everyone signed out', JOINUNAVAIL: 'nobody was available', LEAVEUNAVAIL: 'nobody was available' };
const STEP = {
  number: (s) => `Arrived on ${formatNumber(s.did) || 'a number'}${s.name ? ` (${s.name})` : ''}`,
  flow: (s) => `Entered call flow "${s.name}"`,
  ivr: (s) => (s.key ? `Pressed ${s.key} at "${s.node}"` : `Passed "${s.node}"`),
  group: (s, dir) => `Rang group ${partyLabel(s.target, dir)}`,
  user: (s, dir) => `Rang ${partyLabel(s.target, dir)}`,
  queue: (s, dir) => `Waiting in queue for ${partyLabel(s.group, dir)}${s.position ? ` (position ${s.position})` : ''}`,
  'queue-exit': (s) => `Left the queue: ${QUEUE_EXIT[s.status] || s.status || 'no answer'}`,
  forward: (s, dir) => `Forwarded by ${partyLabel(s.from, dir)} to ${formatNumber(s.to)}`,
  answered: (s, dir) => `Answered${s.by ? ` by ${partyLabel(s.by, dir)}` : ''}`,
  callback: (s, dir) => `Asked ${partyLabel(s.group, dir)} for a callback`,
  voicemail: (s, dir) => `Sent to voicemail for ${partyLabel(s.mailbox, dir)}`,
  recording: () => 'Recording started (once answered)',
  'click-to-call': (s, dir) => `Click-to-call: rang ${partyLabel(s.extension, dir)} first, then dialed ${formatNumber(s.number)}`,
};

// The call's recording, and its transcript if someone asked for one. Transcribing only ever starts from the
// button: it keeps the server's CPU busy for a while on a long call.
function Recording({ c, dir, isAdmin }) {
  const base = `/api/calls/${encodeURIComponent(c.id)}`;
  const toast = useToast();
  const audio = useRef(null);
  // Turn times are shown on the call's clock, like the timeline; the recording starts at the answer, so seeking
  // uses the time into the recording.
  const seek = (sec) => { const a = audio.current; if (!a) return; a.currentTime = sec; a.play().catch(() => {}); };
  const findContact = useContactLookup();
  const [open, setOpen] = useState(true);
  // The caller by number (or contact name and number), not the caller ID name, which is often a flow's tag ("Service:").
  const names = { caller: partyLabel(c.from_num, dir, findContact), answer: answeredParty(c, dir)?.name || 'Answered' };
  const [t, setT] = useState(null); // { transcript, status, available }; null while loading or no recording file
  const load = useCallback(() => { api.get(`${base}/transcript`).then(setT).catch(() => setT(null)); }, [base]);
  useEffect(load, [load]);
  useLiveEvents(load, ['call.transcribed']);
  const start = async () => {
    try { setT(await api.post(`${base}/transcribe`).then((r) => ({ ...t, ...r }))); } catch (e) { toast(e.message, 'error'); }
  };
  const protect = async (on) => {
    try { const r = await api.post(`${base}/protect`, { protected: on }); setT({ ...t, ...r }); toast(on ? 'Recording protected' : 'Protection removed'); } catch (e) { toast(e.message, 'error'); }
  };
  const gone = t && !t.audio; // deleted by the retention setting; the transcript (if any) stays
  return (
    <>
      <div className="section-title">Recording</div>
      {gone
        ? <div className="muted small" style={{ marginBottom: 6 }}>The recording was deleted{t.deletedAt ? ` ${fmtWhen(t.deletedAt)}` : ''} by the call recording retention setting.</div>
        : <audio ref={audio} controls preload="none" src={`${base}/recording`} style={{ width: '100%', marginBottom: 6 }} />}
      {t && !gone && (isAdmin
        ? <Toggle title="Protect recording" checked={!!t.protected} onChange={protect} />
        : t.protected && <div className="muted small" style={{ marginBottom: 6 }}><ShieldCheck size={13} style={{ verticalAlign: -2, marginRight: 4 }} />Protected from automatic deletion</div>)}
      {t && (t.status || (t.available && !gone)) && <>
        <div className="section-title" style={{ display: 'flex', alignItems: 'center' }}>
          {t.status === 'done'
            ? <button type="button" className="section-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>Transcript{open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}</button>
            : 'Transcript'}
          {t.status === 'done' && <a className="btn sm ghost" style={{ marginLeft: 'auto', textTransform: 'none', letterSpacing: 0 }} href={`${base}/transcript.pdf`} download><Download size={13} />PDF</a>}
        </div>
        {(open || t.status !== 'done') && <div className="vm-transcript" style={{ whiteSpace: 'pre-wrap' }}>
          {t.status === 'pending' ? <span className="muted">Transcribing… a long call can take a few minutes.</span>
            : t.status === 'done' && t.segments?.length ? <div className="call-turns">{t.segments.map((s, i) => (
              <div key={i} className={`call-turn ${s.who}`}>
                <div className="who"><b>{names[s.who]}</b>{gone ? <span className="ts">{fmtDuration(s.start + (t.offset || 0))}</span> : <button type="button" className="ts" title="Play from here" onClick={() => seek(s.start)}>{fmtDuration(s.start + (t.offset || 0))}</button>}</div>
                <div>{s.text}</div>
              </div>))}</div>
            : t.status === 'done' ? (t.transcript || <span className="muted">No speech in this recording.</span>)
            : <>{t.status === 'failed' && <span className="muted">Couldn't transcribe this call. </span>}
              {t.available && !gone && <button type="button" className="btn sm" style={{ marginLeft: 0 }} onClick={start}><FileText size={13} />{t.status === 'failed' ? 'Try again' : 'Transcribe'}</button>}</>}
        </div>}
      </>}
    </>
  );
}

function CallDetail({ c, dir, isAdmin, party, onClose }) {
  const t0 = new Date(c.started_at).getTime();
  return (
    <Drawer title="Call details" onClose={onClose}>
      <div className="row" style={{ marginBottom: 18 }}>
        <div><div className="muted small">From</div><div>{c.from_name || partyLabel(c.from_num, dir)}</div><div className="muted small">{formatNumber(c.from_num)}</div></div>
        <div><div className="muted small">To</div><div>{partyLabel(c.to_num, dir)}</div></div>
      </div>
      {callable(party) && <button className="btn primary" style={{ marginBottom: 18 }} onClick={() => dialNumber(party)}><Phone size={15} />Call {partyLabel(party, dir)}</button>}
      <div className="row" style={{ marginBottom: 18 }}>
        <div><div className="muted small">Result</div><StatusBadge status={c.status} /></div>
        <div><div className="muted small">Talk time</div>{fmtDuration(c.talk_seconds)}</div>
        <div><div className="muted small">Total</div>{fmtDuration(c.duration)}</div>
      </div>
      {isRecorded(c) && <Recording c={c} dir={dir} isAdmin={isAdmin} />}
      <div className="section-title">Timeline</div>
      <div className="order-list">
        <div className="order-item"><span className="muted small num" style={{ width: 44 }}>0:00</span><span className="n">Call started · {fmtWhen(c.started_at)}</span></div>
        {(c.path || []).map((s, i) => (
          <div key={i} className="order-item"><span className="muted small num" style={{ width: 44 }}>{fmtDuration((new Date(s.at) - t0) / 1000)}</span><span className="n">{STEP[s.step]?.(s, dir) || s.step}</span></div>
        ))}
        <div className="order-item"><span className="muted small num" style={{ width: 44 }}>{fmtDuration(c.duration)}</span><span className="n">Call ended</span></div>
      </div>
      {c.missed_exts?.length > 0 && <><div className="section-title">Missed by</div><div className="chips">{c.missed_exts.map((e) => <span key={e} className="chip" style={{ paddingRight: 10 }}>{partyLabel(e, dir)}</span>)}</div></>}
      <div className="section-title">Call ID</div><div className="mono muted">{c.id}</div>
    </Drawer>
  );
}
