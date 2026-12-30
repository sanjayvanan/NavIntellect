// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const adminApi = vi.hoisted(() => ({ ingest: vi.fn(), startIngest: vi.fn(), stopIngest: vi.fn() }))
vi.mock('../services/admin', () => ({ adminApi }))

import IngestSection from './IngestSection'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const status = (o) => ({
  state: 'stopped', enabled: true, key_set: true, process_running: false, managed: false, can_start_process: true,
  connected: false, error: null, messages_per_second: 0, last_message_at: null, started_at: null, ...o,
})
const RUNNING = status({ state: 'running', process_running: true, managed: true, connected: true, messages_per_second: 52.4, last_message_at: new Date().toISOString(), started_at: new Date().toISOString() })

let root
let host
const render = async (props = {}) => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  await act(async () => root.render(<IngestSection shipsLastHour={1234} {...props} />))
}
const button = () => host.querySelector('.adm-feed-button')
const click = (el) => act(async () => el.dispatchEvent(new MouseEvent('click', { bubbles: true })))

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }))
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe('IngestSection (admin: live feed)', () => {
  it('starts the ingestor when none is running, and tells the dashboard', async () => {
    const onChange = vi.fn()
    adminApi.ingest.mockResolvedValue(status({}))
    adminApi.startIngest.mockResolvedValue(RUNNING)
    await render({ onChange })
    expect(host.querySelector('.adm-pill').textContent).toBe('Ingestor not running')
    expect(button().textContent).toBe('Start ingestor')
    expect(host.textContent).toContain('Press Start: the server starts it')

    adminApi.ingest.mockResolvedValue(RUNNING)
    await click(button())
    expect(adminApi.startIngest).toHaveBeenCalledTimes(1)
    expect(host.querySelector('.adm-pill').textContent).toBe('Live · receiving ships')
    expect(host.querySelector('.adm-pill').className).toContain('on')
    expect(button().textContent).toBe('Stop ingestor')
    expect(host.textContent).toContain('52.4 /s')
    expect(host.textContent).toContain('Started by the server')
    expect(host.textContent).toContain('1,234')
    expect(onChange).toHaveBeenCalled()
  })

  it('stops the feed and offers Start again', async () => {
    adminApi.ingest.mockResolvedValue(RUNNING)
    await render()
    const paused = status({ state: 'paused', enabled: false, process_running: true, managed: true })
    adminApi.stopIngest.mockResolvedValue(paused)
    adminApi.ingest.mockResolvedValue(paused)
    await click(button())
    expect(adminApi.stopIngest).toHaveBeenCalledTimes(1)
    expect(host.querySelector('.adm-pill').textContent).toBe('Stopped')
    expect(button().textContent).toBe('Start ingestor')
  })

  it('says why no ships arrive when the AIS provider cannot be reached', async () => {
    adminApi.ingest.mockResolvedValue(status({ state: 'connecting', process_running: true, error: 'getaddrinfo ENOTFOUND stream.aisstream.io' }))
    await render()
    expect(host.querySelector('.adm-pill').textContent).toBe('Cannot reach aisstream · retrying')
    expect(host.textContent).toContain('The AIS provider cannot be reached')
    expect(button().textContent).toBe('Stop ingestor')
    // It retries by itself, so the page does not poll fast for ever.
    adminApi.ingest.mockClear()
    await act(async () => vi.advanceTimersByTimeAsync(9000))
    expect(adminApi.ingest).not.toHaveBeenCalled()
    await act(async () => vi.advanceTimersByTimeAsync(1500))
    expect(adminApi.ingest).toHaveBeenCalledTimes(1)
  })

  it('explains a missing API key and a failed request', async () => {
    adminApi.ingest.mockResolvedValue(status({ state: 'no_key', key_set: false, process_running: true }))
    await render()
    expect(host.textContent).toContain('AISSTREAM_API_KEY is not set')
    adminApi.stopIngest.mockRejectedValue(new Error('Requires role admin'))
    await click(button())
    expect(host.querySelector('[role="alert"]').textContent).toBe('Requires role admin')
  })
})
