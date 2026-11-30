/** Wording and look of an AI watch event (Watch panel and map markers). */

export const WATCH_TYPES = [
  { id: 'dark_gap', label: 'Went dark', icon: '📡' },
  { id: 'dark_jump', label: 'Reappeared far away', icon: '⇢' },
  { id: 'position_jump', label: 'One MMSI, two places', icon: '⧉' },
  { id: 'loiter_at_sea', label: 'Loitering at sea', icon: '⏱' },
  { id: 'rendezvous', label: 'Meeting at sea', icon: '⇄' },
]
const BY_ID = Object.fromEntries(WATCH_TYPES.map((t) => [t.id, t]))

export const watchIcon = (type) => BY_ID[type]?.icon ?? '!'

/** Severity look from the score: the same colours as zone alerts. */
export const watchSeverity = (score) => (score >= 70 ? 'critical' : score >= 45 ? 'warning' : 'info')
export const SEVERITY_COLOR = { critical: '#e53935', warning: '#f59e0b', info: '#1e88e5' }

const n = (v, d = 0) => (v == null || Number.isNaN(Number(v)) ? '?' : Number(v).toFixed(d))
const name = (e) => e.vessel_name?.trim() || `MMSI ${e.mmsi}`
const otherName = (e) => e.other_vessel_name?.trim() || (e.other_mmsi ? `MMSI ${e.other_mmsi}` : 'another ship')

/** { title, detail } for one event. */
export function describeWatch(e) {
  const f = e.facts || {}
  const ended = Boolean(e.ended_at)
  switch (e.type) {
    case 'dark_gap':
      return {
        title: `${name(e)} went dark`,
        detail:
          ended && f.heard_again
            ? `Heard again after ${n(f.silent_minutes)} min, ${n(f.moved_km, 1)} km away`
            : `Silent ${n(f.silent_minutes)} min · ${n(f.ships_heard_within_20km)} ships nearby still heard`,
      }
    case 'dark_jump':
      return { title: `${name(e)} reappeared ${n(f.moved_km)} km away`, detail: `After ${n(f.silent_minutes)} min silent · implies ${n(f.implied_knots)} kn` }
    case 'position_jump':
      return { title: `${name(e)}: one MMSI in two places`, detail: `${n(f.jumps_last_hour)} impossible jumps · up to ${n(f.max_implied_knots)} kn` }
    case 'loiter_at_sea':
      return { title: `${name(e)} loitering at sea`, detail: `${n(f.minutes)} min within 1 km at ${n(f.speed_kn, 1)} kn` }
    case 'rendezvous':
      return { title: `${name(e)} and ${otherName(e)} met at sea`, detail: `${n(f.minutes)} min, ${n(f.distance_m)} m apart` }
    default:
      return { title: `${name(e)}: ${String(e.type).replace(/_/g, ' ')}`, detail: '' }
  }
}

/** "Why this score": the named facts behind it, one per line. */
export const scoreReasons = (e) => (e.reasons || []).map((r) => `${r.points > 0 ? '+' : ''}${r.points}  ${r.fact}`).join('\n')
