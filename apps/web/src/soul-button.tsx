/** Lightweight liquid button & hue picker for WhoTab; heavy Markdown sheets live in lazy-loaded `soul.tsx`. */
import { ArrowUpRight } from 'lucide-react'
import type { CSSProperties, ReactNode } from 'react'

export type Pair = [number, number]
const YELLOW = (h: number) => { const x = ((h % 360) + 360) % 360; return x >= 70 && x <= 110 }

/** A random start hue whose three stops all stay out of the yellow band. */
export function pickHues(rand = Math.random): { soul: Pair; memory: Pair } {
  let h = 0
  for (let i = 0; i < 50; i++) { h = Math.floor(rand() * 360); if (![h, h + 28, h + 56].some(YELLOW)) break }
  const n = (x: number) => x % 360
  return { soul: [n(h), n(h + 28)], memory: [n(h + 28), n(h + 56)] }
}

export const liquidStyle = ([a, b]: Pair): CSSProperties => ({
  ['--l1' as string]: `oklch(0.66 0.135 ${a})`,
  ['--l2' as string]: `oklch(0.66 0.135 ${b})`,
})

export function LiquidButton({ hues, icon, title, sub, onClick }: { hues: Pair; icon: ReactNode; title: string; sub: string; onClick(): void }) {
  return <button type="button" onClick={onClick} style={liquidStyle(hues)} aria-label={`${title}，${sub}`}
    className="liquid press flex h-28 flex-1 flex-col rounded-[18px] p-3.5 text-left">
    <span className="flex w-full items-start justify-between">{icon}<ArrowUpRight size={15} className="opacity-80" /></span>
    <span className="flex-1" />
    <span className="text-lg leading-tight font-semibold">{title}</span>
    <span className="mt-0.5 text-xs opacity-85 tabular-nums">{sub}</span>
  </button>
}
