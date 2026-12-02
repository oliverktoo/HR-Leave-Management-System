// 📍 link to a GPS position on Google Maps, with how accurate it was.
// Accuracy over ~100 m (indoors, weak signal, laptop) is only approximate.
import type { SessionLocation } from '../../services/attendanceService';

const mapUrl = (lat: number, lng: number) => `https://www.google.com/maps?q=${lat},${lng}`;
const km = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(m >= 10_000 ? 0 : 1)} km` : `${Math.round(m)} m`);

export function MapLink({ lat, lng, accuracy, label = '📍', title }: {
  lat: number | string | null | undefined; lng: number | string | null | undefined;
  accuracy?: number | string | null; label?: string; title?: string;
}) {
  if (lat == null || lng == null || lat === '' || lng === '') return null;
  const acc = accuracy == null || accuracy === '' ? null : Number(accuracy);
  const rough = acc != null && acc > 100;
  return (
    <a href={mapUrl(Number(lat), Number(lng))} target="_blank" rel="noopener noreferrer"
      title={`${title ?? 'Open on Google Maps'}${acc != null ? ` — GPS accurate to about ${km(acc)}` : ''}`}
      style={{ whiteSpace: 'nowrap', textDecoration: 'none', fontWeight: 600, color: rough ? '#b45309' : '#2563eb' }}>
      {label}{acc != null && <span style={{ fontWeight: 400, fontSize: '0.72em' }}> ±{km(acc)}</span>}
    </a>
  );
}

const MODE = { office: '🏢 Office', field: '⚽ Field', remote: '💻 Remote' } as const;
const hhmm = (iso: string | null) => iso
  ? new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' }) : '…';

/** One line per session: mode, place, times, map links for sign-in and sign-out, distance from the office. */
export function SessionLocations({ sessions }: { sessions: SessionLocation[] | undefined }) {
  if (!sessions || sessions.length === 0) return null;
  return (
    <div style={{ display: 'grid', gap: 3, marginTop: 4 }}>
      {sessions.map(s => (
        <div key={s.id} style={{ fontSize: '0.75rem', color: '#475569', display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'baseline' }}>
          <span>{MODE[s.mode] ?? s.mode}{s.place ? ` — ${s.place}` : ''}</span>
          <span style={{ color: '#94a3b8' }}>{hhmm(s.started_at)}–{s.ended_at ? hhmm(s.ended_at) : 'now'}</span>
          <MapLink lat={s.start_lat} lng={s.start_lng} accuracy={s.start_accuracy} label="📍 in" title="Where they signed in" />
          <MapLink lat={s.end_lat} lng={s.end_lng} accuracy={s.end_accuracy} label="📍 out" title="Where they signed out" />
          {s.distance_m != null && <span style={{ color: '#94a3b8' }}>{km(s.distance_m)} from office</span>}
        </div>
      ))}
    </div>
  );
}
