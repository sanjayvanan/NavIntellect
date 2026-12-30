/* eslint-disable react/prop-types -- internal component; the project does not use PropTypes */

import { AREA_PRESETS, boxArea } from './areas'

/**
 * Editor for a list of boxes on the map (the AI watch areas, the live feed areas): four corner
 * numbers per box, Remove, and presets to add. `presets`: which AREA_PRESETS labels to offer.
 */
function AreasEditor({ areas, onChange, title = 'Watch areas', hint = 'Corners in degrees (south-west and north-east). Ships are watched inside these boxes only.', presets, showArea = false }) {
  const set = (i, corner, axis, v) => onChange(areas.map((a, j) => (j !== i ? a : a.map((c, k) => (k !== corner ? c : c.map((x, l) => (l === axis ? v : x)))))))
  const offered = presets ? AREA_PRESETS.filter((p) => presets.includes(p.label)) : AREA_PRESETS.filter((p) => ['India coast', 'Singapore Strait', 'Strait of Hormuz'].includes(p.label))
  return (
    <div className="adm-areas">
      <span className="adm-areas-title">{title}</span>
      <small>{hint}</small>
      {areas.map((a, i) => (
        <div className="adm-area" key={i}>
          {[
            [0, 0, 'South lat'],
            [0, 1, 'West lon'],
            [1, 0, 'North lat'],
            [1, 1, 'East lon'],
          ].map(([c, ax, l]) => (
            <label key={l}>
              <span>{l}</span>
              <input type="number" step="0.1" value={a[c][ax]} onChange={(e) => set(i, c, ax, e.target.value === '' ? '' : Number(e.target.value))} />
            </label>
          ))}
          {showArea && <span className="adm-area-size">{Math.round(boxArea(a) * 10) / 10} sq°</span>}
          <button type="button" className="adm-link" disabled={areas.length === 1} onClick={() => onChange(areas.filter((_, j) => j !== i))}>
            Remove
          </button>
        </div>
      ))}
      <div className="adm-presets">
        <span>Add:</span>
        {offered.map((p) => (
          <button key={p.label} type="button" disabled={areas.length >= 10} onClick={() => onChange([...areas, p.box])}>
            {p.label}
          </button>
        ))}
        <button type="button" disabled={areas.length >= 10} onClick={() => onChange([...areas, [[0, 0], [1, 1]]])}>
          Custom box
        </button>
      </div>
    </div>
  )
}

export default AreasEditor
