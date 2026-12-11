import { AwsClient } from 'aws4fetch'
import type { Config } from '../config.ts'

/** Where file bytes are kept. Cloudflare R2 in production (any S3 API works); memory in tests. */
export type FileStore = {
  put(key: string, body: Uint8Array, mime: string): Promise<void>
  /** The bytes, or null when the object is gone. */
  get(key: string): Promise<Uint8Array | null>
  delete(key: string): Promise<void>
}

/** The S3 store when all four FILES_S3_* settings are there; otherwise files are off. */
export function storeFromConfig(config: Config): FileStore | null {
  const { FILES_S3_ENDPOINT, FILES_S3_BUCKET, FILES_S3_ACCESS_KEY_ID, FILES_S3_SECRET_ACCESS_KEY } =
    config
  if (
    !FILES_S3_ENDPOINT ||
    !FILES_S3_BUCKET ||
    !FILES_S3_ACCESS_KEY_ID ||
    !FILES_S3_SECRET_ACCESS_KEY
  )
    return null
  const client = new AwsClient({
    accessKeyId: FILES_S3_ACCESS_KEY_ID,
    secretAccessKey: FILES_S3_SECRET_ACCESS_KEY,
    service: 's3',
    region: config.FILES_S3_REGION,
  })
  const url = (key: string) =>
    `${FILES_S3_ENDPOINT.replace(/\/+$/, '')}/${encodeURIComponent(FILES_S3_BUCKET)}/${key.split('/').map(encodeURIComponent).join('/')}`
  return {
    async put(key, body, mime) {
      const res = await client.fetch(url(key), {
        method: 'PUT',
        body,
        headers: { 'Content-Type': mime, 'Content-Length': String(body.byteLength) },
      })
      if (!res.ok) throw new Error(`storage put failed: ${res.status} ${await res.text()}`)
    },
    async get(key) {
      const res = await client.fetch(url(key))
      if (res.status === 404) return null
      if (!res.ok) throw new Error(`storage get failed: ${res.status}`)
      return new Uint8Array(await res.arrayBuffer())
    },
    async delete(key) {
      const res = await client.fetch(url(key), { method: 'DELETE' })
      if (!res.ok && res.status !== 404) throw new Error(`storage delete failed: ${res.status}`)
    },
  }
}

/** Keeps files in memory: for tests and a local run without R2 (FILES_STORE=memory). */
export function memoryStore(): FileStore & { keys(): string[] } {
  const objects = new Map<string, Uint8Array>()
  return {
    async put(key, body) {
      objects.set(key, body)
    },
    async get(key) {
      return objects.get(key) ?? null
    },
    async delete(key) {
      objects.delete(key)
    },
    keys: () => [...objects.keys()],
  }
}
