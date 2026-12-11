/** What a file may be, by its declared type: images and voice recordings, nothing else. */
export const ALLOWED = {
  'image/webp': 'image',
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/gif': 'image',
  'audio/webm': 'audio',
  'audio/ogg': 'audio',
  'audio/mp4': 'audio',
} as const

export type Mime = keyof typeof ALLOWED
export type Kind = (typeof ALLOWED)[Mime]

/** Images up to 8 MB (an animated GIF is sent as it is); voice up to 3 MB (2 minutes is about 1). */
export const MAX_BYTES: Record<Kind, number> = { image: 8 * 1024 * 1024, audio: 3 * 1024 * 1024 }

export const isMime = (value: string): value is Mime => value in ALLOWED

const startsWith = (bytes: Uint8Array, signature: number[], at = 0) =>
  signature.every((byte, index) => bytes[at + index] === byte)
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0))

/**
 * Whether the bytes really are the declared type, by their first bytes: a file is served back
 * with the type it was stored as, so a page or a script must not pass as a picture.
 */
export function matchesType(bytes: Uint8Array, mime: Mime): boolean {
  switch (mime) {
    case 'image/webp':
      return startsWith(bytes, ascii('RIFF')) && startsWith(bytes, ascii('WEBP'), 8)
    case 'image/jpeg':
      return startsWith(bytes, [0xff, 0xd8, 0xff])
    case 'image/png':
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    case 'image/gif':
      return startsWith(bytes, ascii('GIF87a')) || startsWith(bytes, ascii('GIF89a'))
    case 'audio/webm':
      return startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])
    case 'audio/ogg':
      return startsWith(bytes, ascii('OggS'))
    case 'audio/mp4':
      return startsWith(bytes, ascii('ftyp'), 4)
  }
}
