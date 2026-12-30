import { createSlice, createAsyncThunk, original } from '@reduxjs/toolkit'
import { apiFetch } from '../services/api'

// Applies the active type/speed/search filters to the full ship list.
const applyFilters = (ships, filters) => {
  const q = (filters.searchQuery || '').toLowerCase()
  return ships.filter(ship =>
    (!filters.type || ship.type === filters.type) &&
    ship.speed_over_ground >= filters.speedRange.min &&
    ship.speed_over_ground <= filters.speedRange.max &&
    (!q || ship.track_name.toLowerCase().includes(q) || ship.mmsi.toString().includes(q))
  )
}

// Most recently heard ships per map request; the world has 50k+, more than the map can draw.
export const MAP_SHIP_LIMIT = 5000
// Must match FULL_DETAIL_ZOOM in backend/src/api/shipCache.ts.
export const FULL_DETAIL_ZOOM = 10

/**
 * Loads ships for the map.
 * - bbox: [minLon, minLat, maxLon, maxLat] of the viewport, or null for anywhere
 * - zoom: map zoom; zoomed out, the server returns one representative ship per grid cell
 *   (level of detail), zoomed in (>= FULL_DETAIL_ZOOM) every ship
 * - density: grid cells per 256 px tile (see config/shipDensity.js); null with zoom >= FULL_DETAIL_ZOOM = no thinning
 */
export const fetchShips = createAsyncThunk(
  'ships/fetchShips',
  async ({ bbox = null, zoom = null, density = null } = {}, { rejectWithValue, signal }) => {
    try {
      const params = new URLSearchParams({ hours: '50', limit: String(MAP_SHIP_LIMIT) })
      if (bbox) params.set('bbox', bbox.join(','))
      if (zoom != null) params.set('zoom', String(Math.floor(zoom)))
      if (density != null) params.set('density', String(density))
      return await apiFetch(`/api/ships/trackList?${params}`, { signal })
    } catch (error) {
      return rejectWithValue(error.message)
    }
  }
)

const initialState = {
  data: [],
  filteredShips: [],
  status: 'idle',
  error: null,
  currentRequestId: null, // latest fetchShips request; older responses are ignored
  selectedShip: null,
  filters: {
    type: null,
    speedRange: { min: 0, max: 100 },
    searchQuery: ''
  },
  // Track history drawn for one ship (TrackLayer). mmsi null = no track shown.
  track: { mmsi: null, hours: 24, status: 'idle', points: 0, error: null },
  // MMSI of the ship shown in the full-screen 3D view (Ship3DHost), or null.
  view3d: null,
}

const noTrack = initialState.track

export const shipSlice = createSlice({
  name: 'ships',
  initialState,
  reducers: {
    setSelectedShip: (state, action) => {
      state.selectedShip = action.payload
      // A track belongs to the selected ship: selecting another ship (or none) hides it.
      if (state.track.mmsi != null && state.track.mmsi !== action.payload?.mmsi) state.track = noTrack
    },
    clearSelectedShip: (state) => {
      state.selectedShip = null
      state.track = noTrack
    },
    /** Payload { mmsi, hours }: show that ship's track for the last `hours`. */
    showTrack: (state, action) => {
      const { mmsi, hours } = action.payload
      state.track = { ...noTrack, mmsi, hours: hours ?? state.track.hours, status: 'loading' }
    },
    /** Payload: mmsi. Opens the 3D view of that ship (it follows the ship until closed). */
    openShip3d: (state, action) => {
      state.view3d = action.payload ?? null
    },
    closeShip3d: (state) => {
      state.view3d = null
    },
    hideTrack: (state) => {
      state.track = { ...noTrack, hours: state.track.hours }
    },
    /** Set by TrackLayer. Payload { mmsi, status: 'loading' | 'ready' | 'failed', points?, error? }. */
    trackStatus: (state, action) => {
      const { mmsi, status, points = 0, error = null } = action.payload
      if (state.track.mmsi !== mmsi) return // a late answer for a track already hidden
      Object.assign(state.track, { status, points, error })
    },
    filterShipsByType: (state, action) => {
      state.filters.type = action.payload
      state.filteredShips = applyFilters(state.data, state.filters)
    },
    filterShipsBySpeed: (state, action) => {
      state.filters.speedRange = action.payload
      state.filteredShips = applyFilters(state.data, state.filters)
    },
    searchShips: (state, action) => {
      state.filters.searchQuery = action.payload
      state.filteredShips = applyFilters(state.data, state.filters)
    },
    // Merges live updates (same shape as trackList rows) by MMSI.
    // Payload: ships[] (adds new ships) or { ships, addNew: false } (only refresh ships already
    // shown, used when zoomed out so live updates don't undo the level-of-detail thinning).
    upsertShips: (state, action) => {
      const { ships, addNew } = Array.isArray(action.payload) ? { ships: action.payload, addNew: true } : action.payload
      // Runs every second on up to 5000 ships, so it works on plain objects: drafting each ship
      // (Immer) costs far more than the update itself.
      const fresh = new Map(ships.map((ship) => [ship.mmsi, ship]))
      let changed = false
      const data = original(state.data).map((old) => {
        const ship = fresh.get(old.mmsi)
        if (!ship) return old
        fresh.delete(old.mmsi)
        changed = true
        // Live updates don't carry cell_count (zoomed-out cluster totals): keep the loaded one.
        return old.cell_count && ship.cell_count == null ? { ...ship, cell_count: old.cell_count } : ship
      })
      if (addNew && fresh.size) {
        changed = true
        data.push(...fresh.values())
      }
      if (!changed) return
      state.data = data
      state.filteredShips = applyFilters(data, original(state).filters)
    },
    clearFilters: (state) => {
      state.filters = initialState.filters
      state.filteredShips = state.data
    }
  },
  extraReducers: (builder) => {
    builder
      .addCase(fetchShips.pending, (state, action) => {
        state.status = 'loading'
        state.currentRequestId = action.meta.requestId
      })
      .addCase(fetchShips.fulfilled, (state, action) => {
        // Panning fires several requests; only the newest one may replace the list.
        if (action.meta.requestId !== state.currentRequestId) return
        state.status = 'succeeded'
        state.data = action.payload
        state.filteredShips = applyFilters(action.payload, state.filters)
        state.error = null
      })
      .addCase(fetchShips.rejected, (state, action) => {
        if (action.meta.requestId !== state.currentRequestId) return
        state.status = 'failed'
        state.error = action.payload || 'Failed to fetch ships'
      })
  }
})

export const { 
  setSelectedShip,
  clearSelectedShip,
  showTrack,
  hideTrack,
  openShip3d,
  closeShip3d,
  trackStatus,
  filterShipsByType,
  filterShipsBySpeed,
  searchShips,
  upsertShips,
  clearFilters
} = shipSlice.actions

export default shipSlice.reducer 