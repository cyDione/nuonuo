/** A task requesting help still opens in preview until the owner explicitly takes over. */
import { useState } from 'react'
import { api, type BrowserOpenResult } from './api'
import { BrowserModal, useBrowsers } from './browser'
import { BrowserSession, taskBrowserTarget } from './browser-session'

export function HandoffModal({ ticketId, reason, onClose }: { ticketId: string; reason: string; onClose(): void }) {
  const browsers = useBrowsers(true)
  // Wait for the first refresh before pinning a possibly uncached task tab. Later polls keep the session mounted.
  if (browsers.isPending || (browsers.isFetching && !browsers.isFetchedAfterMount)) return null
  return <TaskPreview key={ticketId} target={taskBrowserTarget(ticketId, browsers.data)} reason={reason} onClose={onClose} />
}

function TaskPreview({ target, reason, onClose }: { target: BrowserOpenResult; reason: string; onClose(): void }) {
  const [session] = useState(() => new BrowserSession(api.post, target))
  return <BrowserModal session={session} reason={reason} onClose={onClose} />
}
