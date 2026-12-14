import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Resvg, type ResvgRenderOptions } from '@resvg/resvg-js'
import jpeg from 'jpeg-js'
import { auroraHues, auroraSvg, hueOf } from './aurora.ts'

/**
 * Link preview cards: the picture WhatsApp, iMessage, Telegram, Slack and the like show above a
 * shared speik.app link. 1200 by 630 (the size every one of them expects), drawn as SVG and
 * rendered to PNG with resvg, in the app's own font (Geist, bundled in assets/fonts).
 *
 * Composed around the centre, because some apps crop the picture to a square thumbnail.
 */

export const CARD_WIDTH = 1200
export const CARD_HEIGHT = 630

const FONT_DIR = join(import.meta.dirname, '../../assets/fonts')
const fontFiles = readdirSync(FONT_DIR)
  .filter((name) => name.endsWith('.ttf'))
  .map((name) => join(FONT_DIR, name))

const renderOptions = (width = CARD_WIDTH): ResvgRenderOptions => ({
  font: { fontFiles, loadSystemFonts: false, defaultFontFamily: 'Geist' },
  fitTo: { mode: 'width', value: width },
  background: '#0b0b0c',
})

const escapeXml = (text: string) =>
  text.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c] ?? c,
  )

/** Emoji and symbols the bundled font has no glyph for would draw as empty boxes. */
const drawable = (text: string) =>
  text
    .replace(/\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u{FE0F}|\u{200D}|\u{20E3}/gu, '')
    .replace(/\s+/g, ' ')
    .trim()

/** How wide a line of text draws, in pixels, measured by resvg itself with the bundled font. */
function textWidth(text: string, size: number, weight: number): number {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="200"><text x="0" y="150" font-family="Geist" font-size="${size}" font-weight="${weight}" letter-spacing="${-size * 0.02}">${escapeXml(text)}</text></svg>`
  const box = new Resvg(svg, { font: { fontFiles, loadSystemFonts: false } }).getBBox()
  return box ? box.width : 0
}

/** The largest size from `max` down to `min` at which the text fits; below that, cut with an ellipsis. */
function fitLine(text: string, maxWidth: number, max: number, min: number, weight: number) {
  for (let size = max; size >= min; size -= 2) {
    if (textWidth(text, size, weight) <= maxWidth) return { text, size }
  }
  const chars = [...text]
  while (chars.length > 1 && textWidth(`${chars.join('').trimEnd()}…`, min, weight) > maxWidth)
    chars.pop()
  return { text: `${chars.join('').trimEnd()}…`, size: min }
}

const dataUri = (mime: string, bytes: Uint8Array | string) =>
  `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`

const GRAIN = 240
let grain: string | undefined

/**
 * A tile of fine grain, drawn once and repeated over the card: it keeps the dark gradients from
 * banding. Filtering the whole card with noise instead takes some 250 ms a card.
 */
function grainTile(): string {
  grain ??= dataUri(
    'image/png',
    new Resvg(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${GRAIN}" height="${GRAIN}"><filter id="n" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency=".8" numOctaves="1" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 .6 0"/></filter><rect width="100%" height="100%" filter="url(#n)"/></svg>`,
    )
      .render()
      .asPng(),
  )
  return grain
}

/** A soft pool of light: an ellipse whose colour fades out to its edge. Gradients, not blur: smooth and quick. */
const pool = (
  id: string,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  color: string,
  opacity: number,
) =>
  `<radialGradient id="${id}" cx="${cx}" cy="${cy}" r="${rx}" gradientUnits="userSpaceOnUse" gradientTransform="translate(${cx} ${cy}) scale(1 ${ry / rx}) translate(${-cx} ${-cy})"><stop offset="0" stop-color="${color}" stop-opacity="${opacity}"/><stop offset=".45" stop-color="${color}" stop-opacity="${opacity * 0.55}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient>`

/** The dark room, lit from the centre by the given hues: soft pools of light and a fine grain, nothing more. */
function room([h0, h1, h2]: readonly [number, number, number], centerY: number): string {
  return `
<defs>
  ${pool('p0', 600, centerY, 520, 300, `hsl(${h0}, 70%, 46%)`, 0.42)}
  ${pool('p1', 380, centerY + 150, 420, 230, `hsl(${h1}, 70%, 42%)`, 0.24)}
  ${pool('p2', 830, centerY + 130, 420, 230, `hsl(${h2}, 70%, 42%)`, 0.22)}
  <pattern id="grain" width="${GRAIN}" height="${GRAIN}" patternUnits="userSpaceOnUse"><image href="${grainTile()}" width="${GRAIN}" height="${GRAIN}"/></pattern>
  <radialGradient id="vignette" cx=".5" cy=".45" r=".75"><stop offset=".5" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".5"/></radialGradient>
</defs>
<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="#0b0b0c"/>
<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#p1)"/>
<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#p2)"/>
<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#p0)"/>
<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#grain)" opacity=".05"/>
<rect width="${CARD_WIDTH}" height="${CARD_HEIGHT}" fill="url(#vignette)"/>`
}

export type InviteCardChannel = {
  id: string
  name: string
  initials: string
  color: string
  /** The channel's own icon (PNG, JPEG or WebP), when it has one. */
  icon?: { mime: string; bytes: Uint8Array } | null
}

const TILE = 176
const TILE_Y = 120

/** The channel's tile: its icon, or its Aurora light with its initials set as glass over it. */
function tile(channel: InviteCardChannel, hue: number): string {
  const x = (CARD_WIDTH - TILE) / 2
  const r = TILE * 0.22
  const picture = channel.icon
    ? dataUri(channel.icon.mime, channel.icon.bytes)
    : dataUri('image/svg+xml', auroraSvg(channel.id, hue))
  const letters = [...drawable(channel.initials)].slice(0, 3).join('')
  const letterSize = letters.length > 2 ? 58 : letters.length > 1 ? 72 : 92
  const initials =
    channel.icon || !letters
      ? ''
      : `<text x="600" y="${TILE_Y + TILE / 2}" dominant-baseline="central" text-anchor="middle" font-family="Geist" font-weight="600" font-size="${letterSize}" letter-spacing="${-letterSize * 0.03}" fill="url(#glass)" filter="url(#lift)">${escapeXml(letters)}</text>`
  return `
<defs>
  <clipPath id="tile"><rect x="${x}" y="${TILE_Y}" width="${TILE}" height="${TILE}" rx="${r}"/></clipPath>
  <filter id="halo" x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="34"/></filter>
  <filter id="lift" x="-20%" y="-20%" width="140%" height="160%"><feDropShadow dx="0" dy="3" stdDeviation="5" flood-color="#000" flood-opacity=".28"/></filter>
  <linearGradient id="glass" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".98"/><stop offset="1" stop-color="#fff" stop-opacity=".74"/></linearGradient>
  <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".34"/><stop offset=".5" stop-color="#fff" stop-opacity=".06"/><stop offset="1" stop-color="#fff" stop-opacity=".12"/></linearGradient>
</defs>
<image href="${picture}" x="${x}" y="${TILE_Y + 26}" width="${TILE}" height="${TILE}" preserveAspectRatio="xMidYMid slice" filter="url(#halo)" opacity=".55"/>
<g clip-path="url(#tile)">
  <image href="${picture}" x="${x}" y="${TILE_Y}" width="${TILE}" height="${TILE}" preserveAspectRatio="xMidYMid slice"/>
</g>
<rect x="${x + 0.75}" y="${TILE_Y + 0.75}" width="${TILE - 1.5}" height="${TILE - 1.5}" rx="${r - 0.75}" fill="none" stroke="url(#rim)" stroke-width="1.5"/>
${initials}`
}

const text = (
  x: number,
  y: number,
  size: number,
  weight: number,
  fill: string,
  value: string,
  extra = '',
  family = 'Geist',
) =>
  `<text x="${x}" y="${y}" text-anchor="middle" font-family="${family}" font-size="${size}" font-weight="${weight}" fill="${fill}" ${extra}>${escapeXml(value)}</text>`

/** The card for an invite link: the channel's tile and name, and who it is from: Speik. */
export function inviteCardSvg(channel: InviteCardChannel): string {
  const hue = hueOf(channel.color)
  const name = fitLine(drawable(channel.name) || 'a channel', 1040, 76, 46, 600)
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}">
${room(auroraHues(channel.id, hue), TILE_Y + TILE / 2 + 40)}
${tile(channel, hue)}
${text(600, 368, 20, 500, `hsl(${hue}, 70%, 80%)`, 'YOU’RE INVITED TO JOIN', 'letter-spacing="4" fill-opacity=".82"', 'Geist Mono')}
${text(600, 368 + 28 + name.size * 0.92, name.size, 600, '#fff', name.text, `fill-opacity=".94" letter-spacing="${-name.size * 0.02}"`)}
${text(600, 568, 26, 500, '#fff', 'Speik', 'letter-spacing="-.3" fill-opacity=".55"')}
</svg>`
}

/** The card for every other page: the name, and what it is, in one quiet line. */
export function homeCardSvg(): string {
  const hues = [172, 200, 140] as const
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}">
${room(hues, 300)}
<defs>
  <linearGradient id="word" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity=".72"/></linearGradient>
  <filter id="lift" x="-20%" y="-20%" width="140%" height="160%"><feDropShadow dx="0" dy="4" stdDeviation="10" flood-color="#000" flood-opacity=".3"/></filter>
</defs>
${text(600, 330, 148, 600, 'url(#word)', 'Speik', 'letter-spacing="-5" filter="url(#lift)"')}
${text(600, 402, 32, 400, '#fff', 'Clear voice, chat and sharp screen share.', 'letter-spacing="-.3" fill-opacity=".62"')}
${text(600, 446, 32, 400, '#fff', 'Free, in your browser.', 'letter-spacing="-.3" fill-opacity=".62"')}
</svg>`
}

/**
 * Renders a card's SVG to JPEG bytes. JPEG, not PNG: the grain that keeps the dark gradients from
 * banding makes a PNG some 700 KB, and WhatsApp leaves out pictures much over 300 KB.
 */
export function renderCard(svg: string, quality = 86): Buffer {
  const image = new Resvg(svg, renderOptions()).render()
  return jpeg.encode({ data: image.pixels, width: image.width, height: image.height }, quality).data
}
