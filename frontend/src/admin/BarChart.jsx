/* eslint-disable react/prop-types -- internal component; the project does not use PropTypes */
import { useEffect, useRef, useState } from 'react'

const H = 200
const PAD = { top: 12, right: 8, bottom: 22, left: 36 }

/** Rounded-top bar from the baseline (4px radius on the data end only). */
function barPath(x, y, w, h) {
  const r = Math.min(4, w / 2, h)
  if (h <= 0) return ''
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`
}

const niceMax = (v) => {
  if (v <= 4) return 4
  const p = 10 ** Math.floor(Math.log10(v))
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((n) => n >= v)
}

/**
 * One measure per day as bars (one hue: the title names the series, so no legend). Hover a day for
 * its details; `tip(row)` gives the tooltip lines. A table of the same numbers sits under it.
 */
function BarChart({ rows, value, label, tip, unit = '' }) {
  const [hover, setHover] = useState(null)
  // Drawn at the real pixel width, so text and bars keep their size on any screen.
  const plotRef = useRef(null)
  const [W, setW] = useState(640)
  useEffect(() => {
    const el = plotRef.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const max = niceMax(Math.max(0, ...rows.map(value)))
  const iw = W - PAD.left - PAD.right
  const ih = H - PAD.top - PAD.bottom
  const step = iw / Math.max(1, rows.length)
  const bw = Math.max(2, Math.min(28, step * 0.62)) // thin bars, centred in their column
  const labelEvery = Math.max(1, Math.ceil(rows.length / Math.max(2, Math.floor(iw / 70))))
  const y = (v) => PAD.top + ih - (v / max) * ih
  const ticks = [0, max / 2, max]
  const short = (day) => day.slice(5).replace('-', '/')

  return (
    <figure className="adm-chart">
      <div className="adm-chart-plot" ref={plotRef} onMouseLeave={() => setHover(null)}>
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
          {ticks.map((t) => (
            <g key={t}>
              <line className="adm-gridline" x1={PAD.left} x2={W - PAD.right} y1={y(t)} y2={y(t)} />
              <text className="adm-axis" x={PAD.left - 6} y={y(t) + 4} textAnchor="end">
                {Number.isInteger(t) ? t : t.toFixed(1)}
              </text>
            </g>
          ))}
          {rows.map((r, i) => {
            const v = value(r)
            const x = PAD.left + i * step + (step - bw) / 2
            return (
              <g key={r.day}>
                <path className={`adm-bar ${hover === i ? 'hover' : ''}`} d={barPath(x, y(v), bw, y(0) - y(v))} />
                {(i % labelEvery === 0 || i === rows.length - 1) && (
                  <text className="adm-axis" x={x + bw / 2} y={H - 6} textAnchor="middle">
                    {short(r.day)}
                  </text>
                )}
                {/* Hit target: the whole column, wider than the bar */}
                <rect x={PAD.left + i * step} y={PAD.top} width={step} height={ih} fill="transparent" onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} tabIndex={0} aria-label={`${r.day}: ${v}${unit}`} />
              </g>
            )
          })}
        </svg>
        {hover !== null && rows[hover] && (
          <div className="adm-tip" style={{ left: Math.min(W - 90, Math.max(90, PAD.left + (hover + 0.5) * step)) }}>
            <strong>{rows[hover].day}</strong>
            {tip(rows[hover]).map((line) => (
              <span key={line}>{line}</span>
            ))}
          </div>
        )}
      </div>
      <details className="adm-table-toggle">
        <summary>Show as table</summary>
        <table className="adm-table">
          <thead>
            <tr>
              <th>Day</th>
              <th>{label}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.day}>
                <td>{r.day}</td>
                <td>{tip(r).join(' · ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  )
}

export default BarChart
