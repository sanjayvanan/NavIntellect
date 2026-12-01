import L from 'leaflet'
import { shipCategories } from '../config/shipCategories'
import { normalisePositions, worldSize } from './projection'
import { glideDuration, glideProgress, MAX_GLIDE_NORM } from './shipMotion'
import { zoomToBounds } from './navigation'

// The ship arrow from assets/ShipIcon.svg (viewBox 38x33, nose pointing east), centred.
const ARROW = [[37, 16.6], [1.2, 1.7], [8.1, 16.6], [1.2, 31.6]].map(([x, y]) => [x - 19, y - 16.6])
const SELECTED_COLOR = '#f44336'
// How close a tap/click must be to a ship to pick it: a fingertip needs more room than a mouse.
const HIT_RADIUS_PX = window.matchMedia?.('(pointer: coarse)').matches ? 20 : 10

// Clustering: ships within the same CLUSTER_CELL_PX square (in world pixels, so clusters stay
// stable while panning) are drawn as one bubble, until CLUSTER_MAX_ZOOM. The grid uses the
// integer zoom, so bubbles don't reshuffle on every frame of a fractional-zoom animation.
const CLUSTER_CELL_PX = 60
const CLUSTER_MAX_ZOOM = 12
// Clicking a cluster zooms in by at most this many levels (one smooth CSS zoom animation).
const CLUSTER_CLICK_MAX_ZOOM_STEP = 4
// Same colour scheme as Leaflet.markercluster: small / medium / large clusters.
const CLUSTER_STYLES = [
  { max: 10, radius: 14, outer: 'rgba(181, 226, 140, 0.6)', inner: 'rgba(110, 204, 57, 0.85)' },
  { max: 100, radius: 17, outer: 'rgba(241, 211, 87, 0.6)', inner: 'rgba(240, 194, 12, 0.85)' },
  { max: Infinity, radius: 20, outer: 'rgba(253, 156, 115, 0.6)', inner: 'rgba(241, 128, 23, 0.85)' },
]

// Names are drawn next to ships from this zoom on (and only when few enough are visible).
const LABEL_MIN_ZOOM = 11
const LABEL_MAX_COUNT = 400

const SIZE_FACTOR = { small: 0.75, medium: 1, large: 1.35 }

// Smooth movement (see shipMotion.js): while arrows slide to new reports, redraw often enough that
// the fastest one advances about STEP_PX per frame, within these bounds.
const STEP_PX = 0.5
const MIN_FRAME_MS = 16
const MAX_FRAME_MS = 1000

const colorOf = (ship) => (shipCategories[ship.message_type__id] || shipCategories.default).color

/** Arrow length in px for a zoom level: small when zoomed out, bigger close in. */
const arrowSize = (zoom) => (zoom < 4 ? 8 : zoom < 8 ? 10 : 13)

/**
 * Draws all ships on one <canvas> instead of one DOM marker per ship, so thousands of ships pan
 * and update at 60 fps. Optional clustering into count bubbles, name labels and icon size.
 * Handles hit-testing itself: click ship -> onSelect(ship), click cluster -> zoom into it,
 * click elsewhere -> onEmptyClick(); hover -> pointer cursor + tooltip.
 */
export const ShipCanvasLayer = L.Layer.extend({
  options: {
    clustering: true,
    size: 'medium',
    labels: true,
    dark: false,
    /** Ships slide from one reported position to the next (live updates on). */
    animate: true,
  },

  initialize(options) {
    L.setOptions(this, options)
    this._ships = []
    this._pos = { xs: new Float64Array(0), ys: new Float64Array(0) } // normalised Mercator, index-aligned with _ships
    this._selected = null
    this._hits = [] // [x, y, ship] of individual ships drawn in the last frame
    this._clusterHits = [] // [x, y, radius, cluster] of cluster bubbles drawn in the last frame
    this._raf = null
    this._tick = null
    this._glides = new Map() // mmsi -> { x, y, t0, dur }: slide from (x, y) to the reported position
    this._shown = { ships: [], xs: new Float64Array(0), ys: new Float64Array(0) } // positions drawn last frame
  },

  onAdd(map) {
    if (!map.getPane('ships')) {
      const pane = map.createPane('ships')
      pane.style.zIndex = 450 // above tiles/overlays, below popups
      pane.style.pointerEvents = 'none'
    }
    // leaflet-zoom-animated: during a zoom animation the canvas is scaled with the map (see
    // _onAnimZoom) instead of being hidden, so ships never blink out; it is redrawn at zoomend.
    this._canvas = L.DomUtil.create('canvas', 'ship-canvas leaflet-zoom-animated', map.getPane('ships'))
    this._ctx = this._canvas.getContext('2d')
    this._tooltip = L.tooltip({ direction: 'top', offset: [0, -8], className: 'ship-hover-tooltip' })
    map.on('move zoomend resize viewreset', this._schedule, this)
    map.on('click', this._onClick, this)
    map.on('mousemove', this._onMouseMove, this)
    map.on('mouseout', this._clearHover, this)
    if (map._zoomAnimated) map.on('zoomanim', this._onAnimZoom, this)
    this._schedule()
  },

  onRemove(map) {
    map.off('move zoomend resize viewreset', this._schedule, this)
    map.off('click', this._onClick, this)
    map.off('mousemove', this._onMouseMove, this)
    map.off('mouseout', this._clearHover, this)
    map.off('zoomanim', this._onAnimZoom, this)
    this._clearHover()
    if (this._raf) cancelAnimationFrame(this._raf)
    clearTimeout(this._tick)
    L.DomUtil.remove(this._canvas)
  },

  /** ships: legacy rows; selected: the selected ship (drawn on top, never clustered). */
  setData(ships, selected) {
    const now = Date.now()
    // Where each ship was drawn last frame and its report then, to slide on to the new report.
    const before = new Map()
    const shown = this._shown
    for (let i = 0; i < shown.ships.length; i++) {
      if (shown.xs[i] === shown.xs[i]) before.set(shown.ships[i].mmsi, i)
    }
    this._ships = ships || []
    // Project once per data update; each frame is then a multiply-add per ship.
    this._pos = normalisePositions(this._ships, (s) => s.latitude, (s) => s.longitude)
    this._selected = selected || null
    const glides = new Map()
    if (this.options.animate && this._map) {
      const scale = worldSize(this._map.getZoom())
      const { xs, ys } = this._pos
      for (let i = 0; i < this._ships.length; i++) {
        const ship = this._ships[i]
        const j = before.get(ship.mmsi)
        if (j === undefined || xs[i] !== xs[i]) continue
        const prevTs = shown.ships[j].sensor_timestamp
        const ts = ship.sensor_timestamp
        const old = this._glides.get(ship.mmsi)
        if (!(ts > prevTs)) {
          // Same report again (e.g. the 60 s refresh): let a slide in progress finish as it was.
          if (old) glides.set(ship.mmsi, old)
          continue
        }
        // A newer report: slide from where the arrow is now to it, over the real time between reports.
        const dist = Math.hypot(shown.xs[j] - xs[i], shown.ys[j] - ys[i])
        if (dist * scale < 0.5 || dist > MAX_GLIDE_NORM) continue // invisible, or a jump not to animate
        glides.set(ship.mmsi, { x: shown.xs[j], y: shown.ys[j], t0: now, dur: glideDuration(ts - prevTs) })
      }
    }
    this._glides = glides
    this._schedule()
  },

  /** Where a ship is drawn right now (the selected ship's popup follows it), or null. */
  displayedLatLng(mmsi) {
    const { ships, xs, ys } = this._shown
    if (!this._map) return null
    for (let i = 0; i < ships.length; i++) {
      if (ships[i].mmsi !== mmsi || xs[i] !== xs[i]) continue
      const z = this._map.getZoom()
      const w = worldSize(z)
      return this._map.unproject(L.point(xs[i] * w, ys[i] * w), z)
    }
    return null
  },

  /** Display options: { clustering, size: 'small'|'medium'|'large', labels, dark }. */
  setDisplay(display) {
    L.setOptions(this, display)
    this._schedule()
  },

  _schedule() {
    if (this._raf || !this._map) return
    this._raf = requestAnimationFrame(() => {
      this._raf = null
      this._draw()
    })
  },

  /**
   * Zoom animation: scale/translate the last frame like Leaflet's own vector renderer does
   * (L.Renderer._updateTransform), then redraw crisply on zoomend.
   */
  _onAnimZoom(e) {
    const map = this._map
    if (this._drawnCenter == null) return
    const scale = map.getZoomScale(e.zoom, this._drawnZoom)
    const topLeft = map
      .getSize()
      .multiplyBy(0.5 * -scale)
      .add(map.project(this._drawnCenter, e.zoom))
      .subtract(map._getNewPixelOrigin(e.center, e.zoom))
    L.DomUtil.setTransform(this._canvas, topLeft, scale)
  },

  _draw() {
    const map = this._map
    // Mid zoom-animation the canvas is being CSS-scaled; redrawing now would make it jump.
    // zoomend schedules the next draw.
    if (map._animatingZoom) return
    this._drawnCenter = map.getCenter()
    this._drawnZoom = map.getZoom()
    const size = map.getSize()
    const dpr = window.devicePixelRatio || 1
    const canvas = this._canvas
    if (canvas.width !== size.x * dpr || canvas.height !== size.y * dpr) {
      canvas.width = size.x * dpr
      canvas.height = size.y * dpr
      canvas.style.width = `${size.x}px`
      canvas.style.height = `${size.y}px`
    }
    // Keep the canvas glued to the viewport while the map pane is dragged.
    L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]))

    const ctx = this._ctx
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)

    const zoom = map.getZoom()
    const len = arrowSize(zoom) * (SIZE_FACTOR[this.options.size] || 1)
    const selectedMmsi = this._selected?.mmsi
    const origin = map.getPixelBounds().min // world pixel of the container's top-left corner
    const margin = 30

    // 0. Where each ship is drawn now: its reported position, or on its way there from where it
    //    was drawn when that report came in (see shipMotion.js). Never beyond the latest report.
    const ships = this._ships
    const now = Date.now()
    const n = ships.length
    let xs = this._pos.xs
    let ys = this._pos.ys
    if (this.options.animate && this._glides.size) {
      xs = Float64Array.from(xs)
      ys = Float64Array.from(ys)
      for (let i = 0; i < n; i++) {
        const g = this._glides.get(ships[i].mmsi)
        if (!g) continue
        const f = glideProgress(g.t0, g.dur, now)
        if (f >= 1) {
          this._glides.delete(ships[i].mmsi)
          continue
        }
        xs[i] = g.x + (xs[i] - g.x) * f
        ys[i] = g.y + (ys[i] - g.y) * f
      }
    }
    this._shown = { ships, xs, ys }

    // 1. Visible ships in container pixels (normalised Mercator × world size − viewport origin).
    const scale = worldSize(zoom)
    const visible = []
    for (let i = 0; i < ships.length; i++) {
      const nx = xs[i]
      if (nx !== nx) continue // NaN: no position
      const ship = ships[i]
      if (ship.mmsi === selectedMmsi) continue
      const x = nx * scale - origin.x
      const y = ys[i] * scale - origin.y
      if (x < -margin || y < -margin || x > size.x + margin || y > size.y + margin) continue
      visible.push({ ship, x, y, i })
    }

    // 2. Cluster (optional): group by grid cell in world pixels at the integer zoom.
    let singles = visible
    const clusters = []
    if (this.options.clustering && zoom < CLUSTER_MAX_ZOOM && visible.length > 1) {
      const cells = new Map()
      const gridScale = worldSize(Math.floor(zoom)) / CLUSTER_CELL_PX
      for (const v of visible) {
        const key = `${Math.floor(xs[v.i] * gridScale)}:${Math.floor(ys[v.i] * gridScale)}`
        const cell = cells.get(key)
        if (cell) cell.push(v)
        else cells.set(key, [v])
      }
      singles = []
      for (const members of cells.values()) {
        // Zoomed out, the server sends one ship per small area with cell_count = ships it stands
        // for, so bubbles count every ship, not only those sent (else "2" becomes "4" on zoom-in).
        let count = 0
        for (const m of members) count += m.ship.cell_count || 1
        if (count === 1) {
          singles.push(members[0])
          continue
        }
        let sx = 0
        let sy = 0
        for (const m of members) {
          sx += m.x
          sy += m.y
        }
        clusters.push({ x: sx / members.length, y: sy / members.length, members, count })
      }
    }

    // 3. Draw ships, then clusters, labels and the selected ship on top.
    const hits = []
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)'
    for (const v of singles) {
      this._arrow(ctx, dpr, v.x, v.y, v.ship.course_over_ground || 0, len, colorOf(v.ship))
      hits.push([v.x, v.y, v.ship])
    }

    const clusterHits = []
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = 'bold 11px system-ui, -apple-system, sans-serif'
    for (const c of clusters) {
      const n = c.count
      const style = CLUSTER_STYLES.find((s) => n < s.max)
      ctx.beginPath()
      ctx.arc(c.x, c.y, style.radius, 0, Math.PI * 2)
      ctx.fillStyle = style.outer
      ctx.fill()
      ctx.beginPath()
      ctx.arc(c.x, c.y, style.radius - 4, 0, Math.PI * 2)
      ctx.fillStyle = style.inner
      ctx.fill()
      ctx.fillStyle = '#1a1a1a'
      ctx.fillText(n > 999 ? `${Math.round(n / 100) / 10}k` : String(n), c.x, c.y)
      clusterHits.push([c.x, c.y, style.radius, c])
    }

    if (this.options.labels && zoom >= LABEL_MIN_ZOOM && singles.length <= LABEL_MAX_COUNT) {
      ctx.textAlign = 'left'
      ctx.font = '11px system-ui, -apple-system, sans-serif'
      ctx.lineWidth = 3
      ctx.strokeStyle = this.options.dark ? 'rgba(0, 0, 0, 0.8)' : 'rgba(255, 255, 255, 0.9)'
      ctx.fillStyle = this.options.dark ? '#f2f2f2' : '#1a1a1a'
      for (const v of singles) {
        const name = v.ship.track_name || `MMSI ${v.ship.mmsi}`
        ctx.strokeText(name, v.x + len * 0.7 + 3, v.y)
        ctx.fillText(name, v.x + len * 0.7 + 3, v.y)
      }
    }

    if (this._selected?.latitude != null) {
      const s = this._selected
      const si = ships.findIndex((x) => x.mmsi === s.mmsi)
      const p =
        si >= 0 && xs[si] === xs[si]
          ? L.point(xs[si] * scale - origin.x, ys[si] * scale - origin.y)
          : map.latLngToContainerPoint([s.latitude, s.longitude])
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.beginPath()
      ctx.arc(p.x, p.y, len * 1.3, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(244, 67, 54, 0.18)'
      ctx.fill()
      ctx.lineWidth = 1.5
      ctx.strokeStyle = SELECTED_COLOR
      ctx.stroke()
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)'
      this._arrow(ctx, dpr, p.x, p.y, s.course_over_ground || 0, len * 1.5, SELECTED_COLOR)
      hits.push([p.x, p.y, s])
    }
    this._hits = hits
    this._clusterHits = clusterHits
    this.options.onDrawn?.()
    if (this.options.animate) this._scheduleMotion(visible, now, scale)
  },

  /**
   * While arrows slide to new reports, redraws often enough that the fastest visible one advances
   * about STEP_PX per frame (zoomed out that is rarely). With no slide in progress nothing runs.
   */
  _scheduleMotion(visible, now, scale) {
    clearTimeout(this._tick)
    this._tick = null
    if (!this._glides.size) return
    const { xs, ys } = this._pos
    let fastest = 0 // px per ms
    const consider = (i, ship) => {
      const g = this._glides.get(ship.mmsi)
      if (!g) return
      const speed = (Math.hypot(xs[i] - g.x, ys[i] - g.y) * scale) / g.dur
      if (speed > fastest) fastest = speed
    }
    for (const v of visible) consider(v.i, v.ship)
    const si = this._selected ? this._ships.findIndex((x) => x.mmsi === this._selected.mmsi) : -1
    if (si >= 0) consider(si, this._ships[si])
    if (!fastest) {
      // Only off-screen ships are sliding: check again later (they may scroll into view).
      this._tick = setTimeout(() => this._schedule(), MAX_FRAME_MS)
      return
    }
    const wait = Math.min(MAX_FRAME_MS, Math.max(MIN_FRAME_MS, STEP_PX / fastest))
    this._tick = setTimeout(() => {
      this._tick = null
      this._schedule()
    }, wait)
  },

  _arrow(ctx, dpr, x, y, courseDeg, len, color) {
    const a = ((courseDeg - 90) * Math.PI) / 180 // nose points east at 90°, like the old icon
    const s = len / 36
    const cos = Math.cos(a) * s * dpr
    const sin = Math.sin(a) * s * dpr
    ctx.setTransform(cos, sin, -sin, cos, x * dpr, y * dpr)
    ctx.beginPath()
    ctx.moveTo(ARROW[0][0], ARROW[0][1])
    for (let i = 1; i < ARROW.length; i++) ctx.lineTo(ARROW[i][0], ARROW[i][1])
    ctx.closePath()
    ctx.fillStyle = color
    ctx.fill()
    ctx.lineWidth = 21.6 / len // ~0.6 px outline: line width is in the arrow's scaled units
    ctx.stroke()
  },

  /** What is under a container point: { ship } (nearest within HIT_RADIUS_PX), { cluster } or null. */
  _hitTest(point) {
    // Selected ship and single ships first (drawn on top of nothing else), then clusters.
    let best = null
    let bestD = HIT_RADIUS_PX * HIT_RADIUS_PX
    for (const [x, y, ship] of this._hits) {
      const d = (x - point.x) ** 2 + (y - point.y) ** 2
      if (d <= bestD) {
        bestD = d
        best = ship
      }
    }
    if (best) return { ship: best }
    for (const [x, y, r, cluster] of this._clusterHits) {
      if ((x - point.x) ** 2 + (y - point.y) ** 2 <= r * r) return { cluster }
    }
    return null
  },

  /**
   * Zooms into a cluster with one CSS zoom animation (GPU-scaled tiles and canvas, a single
   * redraw at zoomend) instead of flyTo, which redraws everything on every frame and loads tiles
   * at each intermediate zoom. Very large clusters take more than one click.
   */
  _zoomToCluster(cluster) {
    const map = this._map
    let minLat = Infinity
    let minLng = Infinity
    let maxLat = -Infinity
    let maxLng = -Infinity
    for (const { ship } of cluster.members) {
      if (ship.latitude < minLat) minLat = ship.latitude
      if (ship.latitude > maxLat) maxLat = ship.latitude
      if (ship.longitude < minLng) minLng = ship.longitude
      if (ship.longitude > maxLng) maxLng = ship.longitude
    }
    const zoom = map.getZoom()
    const maxZoom = Math.min(zoom + CLUSTER_CLICK_MAX_ZOOM_STEP, map.getMaxZoom())
    const bounds = L.latLngBounds([minLat, minLng], [maxLat, maxLng])
    if (bounds.getNorthEast().equals(bounds.getSouthWest())) bounds.extend(bounds.getCenter().toBounds(200)) // stacked ships
    zoomToBounds(map, bounds, { padding: [60, 60], maxZoom, minZoom: Math.min(zoom + 1, maxZoom) })
  },

  _onClick(e) {
    if (this._map._drawingActive) return // a geofence/ruler is being drawn: clicks place points
    const hit = this._hitTest(e.containerPoint)
    e.shipHit = !!hit // lets the zones layer skip clicks that landed on a ship
    if (hit?.ship) this.options.onSelect?.(hit.ship)
    else if (hit?.cluster) this._zoomToCluster(hit.cluster)
    else this.options.onEmptyClick?.()
  },

  _onMouseMove(e) {
    if (this._map._drawingActive) return this._clearHover()
    const hit = this._hitTest(e.containerPoint)
    if (!hit) {
      this._clearHover()
      return
    }
    this._map.getContainer().style.cursor = 'pointer'
    const key = hit.ship ? `s${hit.ship.mmsi}` : `c${hit.cluster.x},${hit.cluster.y}`
    if (this._hoverKey === key) return
    this._hoverKey = key
    if (hit.ship) {
      this._tooltip.setLatLng([hit.ship.latitude, hit.ship.longitude]).setContent(hit.ship.track_name || `MMSI ${hit.ship.mmsi}`)
    } else {
      const n = hit.cluster.count
      this._tooltip
        .setLatLng(this._map.containerPointToLatLng([hit.cluster.x, hit.cluster.y]))
        .setContent(`${n} ships · click to zoom in`)
    }
    this._map.openTooltip(this._tooltip)
  },

  _clearHover() {
    if (!this._map) return
    this._map.getContainer().style.cursor = ''
    if (this._hoverKey != null) {
      this._hoverKey = null
      this._map.closeTooltip(this._tooltip)
    }
  },
})
