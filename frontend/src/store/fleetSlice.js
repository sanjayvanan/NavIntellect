import { createAsyncThunk, createSelector, createSlice } from '@reduxjs/toolkit'
import { fleetApi } from '../services/fleet'

/**
 * My fleet: the ships the signed-in user follows as their own (sidebar → My fleet). Kept on the
 * server per user; loaded on sign-in and refreshed while the app is open (FleetLayer), so the
 * positions and statuses in the list stay current.
 */

const SHOW_KEY = 'css.fleet.showOnMap'
const readShow = () => {
  try {
    return localStorage.getItem(SHOW_KEY) !== 'false'
  } catch {
    return true
  }
}

/** The name shown for a fleet ship: the user's own label, else the ship's name. */
export const fleetName = (s) => s.label || s.track_name?.trim() || `MMSI ${s.mmsi}`
const byName = (a, b) => fleetName(a).localeCompare(fleetName(b), undefined, { sensitivity: 'base' }) || a.mmsi - b.mmsi

export const loadFleet = createAsyncThunk('fleet/load', (_, { signal }) => fleetApi.list(signal))
/** Payload { mmsi, label?, notes? }. */
export const addFleetShip = createAsyncThunk('fleet/add', (body) => fleetApi.add(body))
/** Payload { mmsi, label?, notes? }. */
export const editFleetShip = createAsyncThunk('fleet/edit', ({ mmsi, ...body }) => fleetApi.edit(mmsi, body))
/** Payload: mmsi. */
export const removeFleetShip = createAsyncThunk('fleet/remove', async (mmsi) => {
  await fleetApi.remove(mmsi)
  return mmsi
})

const initialState = {
  items: [],
  limit: 200,
  status: 'idle', // idle | loading | ready | failed
  error: null,
  showOnMap: readShow(), // ring around fleet ships on the map
}

const fleetSlice = createSlice({
  name: 'fleet',
  initialState,
  reducers: {
    /** Signed out, or another user signed in: forget the previous user's fleet. */
    fleetReset: (state) => ({ ...initialState, showOnMap: state.showOnMap }),
    setShowFleetOnMap: (state, action) => {
      state.showOnMap = Boolean(action.payload)
      try {
        localStorage.setItem(SHOW_KEY, String(state.showOnMap))
      } catch {
        // storage unavailable: the choice lasts until the page is reloaded
      }
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(loadFleet.pending, (state) => {
        if (state.status !== 'ready') state.status = 'loading'
      })
      .addCase(loadFleet.fulfilled, (state, action) => {
        state.items = action.payload.vessels
        state.limit = action.payload.limit
        state.status = 'ready'
        state.error = null
      })
      .addCase(loadFleet.rejected, (state, action) => {
        if (action.meta.aborted) return
        // A failed refresh keeps the list already shown.
        if (state.status !== 'ready') state.status = 'failed'
        state.error = action.error.message || 'Could not load your fleet.'
      })
      .addCase(addFleetShip.fulfilled, (state, action) => {
        state.items = [...state.items.filter((s) => s.mmsi !== action.payload.mmsi), action.payload].sort(byName)
      })
      .addCase(editFleetShip.fulfilled, (state, action) => {
        state.items = state.items.map((s) => (s.mmsi === action.payload.mmsi ? action.payload : s)).sort(byName)
      })
      .addCase(removeFleetShip.fulfilled, (state, action) => {
        state.items = state.items.filter((s) => s.mmsi !== action.payload)
      })
  },
})

export const { fleetReset, setShowFleetOnMap } = fleetSlice.actions

export const selectFleet = (state) => state.fleet.items
export const selectFleetMmsis = createSelector(selectFleet, (items) => new Set(items.map((s) => s.mmsi)))
/** { total, underway, stopped, silent, no_position, alerts } for the summary row. */
export const selectFleetSummary = createSelector(selectFleet, (items) => {
  const n = { total: items.length, underway: 0, stopped: 0, silent: 0, no_position: 0, alerts: 0 }
  for (const s of items) {
    n[s.status] = (n[s.status] ?? 0) + 1
    if (s.open_alerts || s.watch_events) n.alerts++
  }
  return n
})

export default fleetSlice.reducer
