/* eslint-disable react/prop-types -- internal component; the project does not use PropTypes */
import { useState } from 'react'
import { useDispatch, useSelector } from 'react-redux'
import { addFleetShip, removeFleetShip, selectFleetMmsis } from '../store/fleetSlice'
import './FleetPanel.css'

/** "My fleet" row of the ship details: add this ship to the user's fleet, or take it out. */
function FleetToggle({ mmsi }) {
  const dispatch = useDispatch()
  const inFleet = useSelector(selectFleetMmsis).has(mmsi)
  const [state, setState] = useState({ busy: false, error: null })

  const toggle = async () => {
    setState({ busy: true, error: null })
    try {
      await dispatch(inFleet ? removeFleetShip(mmsi) : addFleetShip({ mmsi })).unwrap()
      setState({ busy: false, error: null })
    } catch (err) {
      setState({ busy: false, error: err.message || 'Could not update your fleet.' })
    }
  }

  return (
    <div className="detail-row fleet-row-detail">
      <div className="detail-label">
        <i className="detail-icon">⚓</i>
        <span>My fleet</span>
      </div>
      <div>
        <button
          type="button"
          className={`fleet-toggle ${inFleet ? 'in' : ''}`}
          data-guide="ship.fleet"
          aria-pressed={inFleet}
          disabled={state.busy}
          onClick={toggle}
          title={inFleet ? 'Remove this ship from your fleet' : 'Follow this ship in My fleet'}
        >
          {inFleet ? '★ In my fleet' : '☆ Add to my fleet'}
        </button>
        {state.error && <small className="fleet-toggle-note">{state.error}</small>}
      </div>
    </div>
  )
}

export default FleetToggle
