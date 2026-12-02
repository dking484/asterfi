import { useState } from 'react';
import { api } from '../api.js';
import { useToast, Field, Toggle } from './ui.jsx';

// Call forwarding; the same setting as Redirect on a UniFi phone's status menu.
// path: /api/my/forward, or /api/users/:id/forward for an admin; other: wording for someone else's calls.
export default function Forwarding({ path, initial, onSaved, other = false }) {
  const [fw, setFw] = useState({ number: initial?.number || '', on: !!initial?.on, groups: !!initial?.groups });
  const toast = useToast();
  const save = async (next) => {
    try {
      const r = await api.post(path, next);
      setFw({ number: r.number || next.number, on: r.on, groups: !!r.groups });
      onSaved?.(r);
      toast(r.on ? `Calls forward to ${r.number}` : 'Call forwarding off');
    } catch (e) { toast(e.message, 'error'); }
  };
  return (
    <>
      <Toggle title={other ? 'Forward calls' : 'Forward my calls'} description={other ? "Calls to this user's extension ring this number instead. They can also set it on their phone's status menu." : 'Calls to your extension ring this number instead.'} checked={fw.on}
        onChange={(on) => save({ ...fw, on })} />
      {fw.on && <Toggle title="Include group calls" checked={fw.groups} onChange={(groups) => save({ ...fw, groups })}
        description={fw.groups ? `Ring group and queue calls ring this number too. ${other ? 'They press' : 'You press'} 1 to take an outside-number call.` : `Ring group and queue calls skip ${other ? 'them' : 'you'} and ring the rest of the group.`} />}
      <Field label="Forward to" hint="An outside number or another extension.">
        <div style={{ display: 'flex', gap: 8 }}>
          <input type="tel" value={fw.number} placeholder="(860) 555-0100" onChange={(e) => setFw({ ...fw, number: e.target.value })} />
          <button className="btn" onClick={() => save(fw)}>Save</button>
        </div>
      </Field>
    </>
  );
}
