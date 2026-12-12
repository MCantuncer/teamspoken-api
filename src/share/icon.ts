import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import decodeWebp, { init as initWebp } from '@jsquash/webp/decode.js'
import jpeg from 'jpeg-js'

const require = createRequire(import.meta.url)
let ready: Promise<void> | undefined

/** Channel icons as uploaded: PNG, JPEG or WebP. */
export type Icon = { mime: string; bytes: Uint8Array }

/**
 * An icon the card renderer can draw. resvg reads PNG and JPEG but not WebP, which is what the web
 * app uploads, so a WebP icon is decoded (libwebp, as WebAssembly) and set over the app's dark
 * ground as a JPEG. Undefined when the icon cannot be read: the card then shows the Aurora tile.
 */
export async function drawableIcon(icon: Icon): Promise<Icon | undefined> {
  if (icon.mime === 'image/png' || icon.mime === 'image/jpeg') return icon
  if (icon.mime !== 'image/webp') return undefined
  try {
    ready ??= initWebp({
      wasmBinary: readFileSync(require.resolve('@jsquash/webp/codec/dec/webp_dec.wasm')),
    })
    await ready
    const image = await decodeWebp(
      icon.bytes.buffer.slice(
        icon.bytes.byteOffset,
        icon.bytes.byteOffset + icon.bytes.byteLength,
      ) as ArrayBuffer,
    )
    const pixels = image.data
    // Over #141416, the app's tile ground, where the icon is transparent.
    for (let i = 0; i < pixels.length; i += 4) {
      const a = (pixels[i + 3] ?? 255) / 255
      pixels[i] = Math.round((pixels[i] ?? 0) * a + 0x14 * (1 - a))
      pixels[i + 1] = Math.round((pixels[i + 1] ?? 0) * a + 0x14 * (1 - a))
      pixels[i + 2] = Math.round((pixels[i + 2] ?? 0) * a + 0x16 * (1 - a))
      pixels[i + 3] = 255
    }
    const encoded = jpeg.encode({ data: pixels, width: image.width, height: image.height }, 94)
    return { mime: 'image/jpeg', bytes: encoded.data }
  } catch {
    return undefined
  }
}
