/**
 * The Aurora tile, the same picture the web app draws for a channel without an icon
 * (teamspoken-web src/lib/portrait/portrait.ts). Keep the two in step: a link preview should show
 * the very tile people will see once they join.
 */

const PALETTES: readonly (readonly [number, number, number])[] = [
  [262, 300, 210],
  [195, 165, 230],
  [340, 20, 290],
  [28, 350, 45],
  [150, 185, 95],
  [220, 260, 185],
  [12, 40, 330],
  [280, 230, 320],
  [175, 210, 140],
  [48, 20, 75],
]

/** FNV-1a: a stable 32-bit hash of the id. */
function hash(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** Mulberry32, seeded from the id, so the same id always draws the same lights. */
function seeded(text: string): () => number {
  let a = hash(text)
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const round = (n: number) => Math.round(n * 10) / 10
const wrap = (hue: number) => Math.round((hue + 360) % 360)

/** The three hues a tile is lit from: the channel's hue and two neighbours, or a seeded palette. */
export function auroraHues(seed: string, hue?: number): readonly [number, number, number] {
  if (hue !== undefined) return [wrap(hue), wrap(hue + 28), wrap(hue - 36)]
  const picked = PALETTES[Math.floor(seeded(seed)() * PALETTES.length)] ?? PALETTES[0]
  return picked as readonly [number, number, number]
}

/** The tile's picture as SVG markup, 100 by 100, without the letters. */
export function auroraSvg(seed: string, hue?: number): string {
  const next = seeded(seed)
  const picked = PALETTES[Math.floor(next() * PALETTES.length)] ?? PALETTES[0]
  const palette = hue === undefined ? picked : auroraHues(seed, hue)
  const [h0, h1, h2] = palette as readonly [number, number, number]
  const spots = [
    [20 + next() * 25, 15 + next() * 25, 48],
    [60 + next() * 25, 35 + next() * 30, 44],
    [30 + next() * 40, 75 + next() * 20, 40],
  ] as const
  const lights = [h0, h1, h2]
    .map((each, i) => {
      const [cx, cy, r] = spots[i] as readonly [number, number, number]
      return `<circle cx="${round(cx)}" cy="${round(cy)}" r="${r}" fill="hsl(${each} ${82 - i * 8}% ${62 - i * 6}%)" opacity="${1 - i * 0.18}"/>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<defs>
<filter id="b" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="13"/></filter>
<filter id="g"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 .5 0"/></filter>
<radialGradient id="v" cx=".5" cy=".1" r=".9"><stop offset="0" stop-color="#fff" stop-opacity=".22"/><stop offset=".5" stop-color="#fff" stop-opacity="0"/></radialGradient>
<linearGradient id="d" x1="0" y1="0" x2="0" y2="1"><stop offset=".55" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".28"/></linearGradient>
</defs>
<rect width="100" height="100" fill="hsl(${h0} 45% 18%)"/>
<g filter="url(#b)">${lights}</g>
<rect width="100" height="100" filter="url(#g)" opacity=".1"/>
<rect width="100" height="100" fill="url(#d)"/>
<rect width="100" height="100" fill="url(#v)"/>
</svg>`
}

/** The hue (0 to 360) of a `#rrggbb` colour; 220 when it cannot be read. */
export function hueOf(hex: string): number {
  const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex)
  if (!match) return 220
  const [r, g, b] = [match[1], match[2], match[3]].map(
    (part) => Number.parseInt(part ?? '0', 16) / 255,
  ) as [number, number, number]
  const max = Math.max(r, g, b)
  const d = max - Math.min(r, g, b)
  if (d === 0) return 220
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return Math.round((h * 60 + 360) % 360)
}
