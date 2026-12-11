/**
 * ⌘K lightweight shell: owns the open store, search button, and global shortcut listener;
 * lazy-loads the heavy SearchBox and ArtifactModal only when first opened.
 */
import { Search } from 'lucide-react'
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from 'react'
import { tx } from './i18n'
import { getPrefs, keyLabel, matchesKey } from './prefs'
import { cx, IconButton } from './ui'

const LazySearchBox = lazy(() => import('./SearchBox').then(m => ({ default: m.SearchBox })))
const LazyArtifactModal = lazy(() => import('./preview').then(m => ({ default: m.ArtifactModal })))

let isOpen = false
const listeners = new Set<() => void>()
export function openSearch(open = true) { isOpen = open; listeners.forEach(l => l()) }
const useOpen = () => useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l) }, () => isOpen)

/** ⌘K anywhere opens the box; the button sits at the top right of the tabbed pages. */
export function SearchButton({ className }: { className?: string }) {
  return <IconButton label={tx('搜索 ({0})', keyLabel(getPrefs().keys.search).join(''))} onClick={() => openSearch()} className={cx('size-8', className)}><Search size={17} /></IconButton>
}

export function SearchDialog() {
  const open = useOpen()
  const [file, setFile] = useState<{ id: string; name: string } | null>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (matchesKey(e, getPrefs().keys.search)) { e.preventDefault(); openSearch(!isOpen) } }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [])
  return <>
    {open && <Suspense fallback={null}><LazySearchBox onFile={setFile} /></Suspense>}
    {file && <Suspense fallback={null}><LazyArtifactModal id={file.id} name={file.name} onClose={() => setFile(null)} /></Suspense>}
  </>
}
