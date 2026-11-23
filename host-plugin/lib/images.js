/**
 * Image result helpers: decode a node's base64 raster, persist it through DSH's
 * attachment service and project it back as an `ImageBlock` for `render`.
 *
 * The attachment service is an optional service (`ctx.get('attachments')`).
 * When it is unavailable or rejects the image, tools degrade to a text
 * placeholder instead of throwing, so a screenshot failure never breaks a tool.
 *
 * @module host-plugin/lib/images
 */

/** Media types the host is willing to hand to the attachment service. */
const SUPPORTED_MEDIA_TYPES = new Set(['image/png', 'image/jpeg'])

/** Normalize a node-declared media type to a supported value (png fallback). */
export function normalizeMediaType(mediaType) {
  if (typeof mediaType === 'string') {
    const lowered = mediaType.trim().toLowerCase()
    if (SUPPORTED_MEDIA_TYPES.has(lowered)) return lowered
    if (lowered === 'image/jpg') return 'image/jpeg'
  }
  return 'image/png'
}

/**
 * Decode base64 payload into a Uint8Array.
 * @param {unknown} dataB64
 * @returns {Uint8Array | null}
 */
export function decodeBase64Payload(dataB64) {
  if (typeof dataB64 !== 'string' || dataB64.length === 0) return null
  const cleaned = dataB64.replace(/\s+/g, '')
  if (cleaned.length === 0 || cleaned.length % 4 !== 0) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null
  try {
    const buffer = Buffer.from(cleaned, 'base64')
    if (buffer.length === 0) return null
    return new Uint8Array(buffer)
  } catch {
    return null
  }
}

/**
 * Resolve the optional attachment service without requiring injection.
 * @param {object} ctx - Cordis plugin context
 */
export function getAttachmentStore(ctx) {
  try {
    const store = typeof ctx?.get === 'function' ? ctx.get('attachments') : undefined
    if (store && typeof store.saveImage === 'function') return store
  } catch {
    // optional service: absence is not an error
  }
  return undefined
}

/**
 * Persist a node-provided image and return the durable attachment reference.
 * @param {object} ctx - Cordis plugin context
 * @param {{ dataB64?: unknown, mediaType?: unknown, name?: unknown }} input
 * @returns {Promise<{ ok: true, attachment: object } | { ok: false, reason: string }>}
 */
export async function saveImageAttachment(ctx, input = {}) {
  const data = decodeBase64Payload(input.dataB64)
  if (data === null) return { ok: false, reason: 'the node returned an empty or invalid base64 image payload' }
  const store = getAttachmentStore(ctx)
  if (store === undefined) {
    return { ok: false, reason: 'image attachments are unavailable in this DSH profile; the image was not saved' }
  }
  const mediaType = normalizeMediaType(input.mediaType)
  const name = typeof input.name === 'string' && input.name.length > 0 ? input.name.slice(0, 128) : undefined
  try {
    const attachment = await store.saveImage({ data, mediaType, ...(name === undefined ? {} : { name }) })
    if (!attachment || typeof attachment !== 'object') {
      return { ok: false, reason: 'the DSH attachment service did not return an image reference' }
    }
    return { ok: true, attachment }
  } catch (error) {
    return { ok: false, reason: `the DSH attachment service rejected the image: ${error?.message ?? String(error)}` }
  }
}

/**
 * Strip the embedded attachment object for the text companion block.
 * @param {unknown} value
 */
function withoutAttachment(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  const { attachment, ...rest } = value
  return rest
}

/**
 * Render a tool value that may carry an image attachment.
 * @param {unknown} value
 * @param {string} [summary]
 * @returns {Array<{ type: 'image', attachment: object } | { type: 'text', text: string }>}
 */
export function renderImageValue(value, summary = '') {
  const blocks = []
  const attachment = typeof value === 'object' && value !== null ? value.attachment : undefined
  const hasAttachment = attachment !== undefined
    && typeof attachment === 'object'
    && attachment !== null
    && typeof attachment.attachmentId === 'string'
  if (hasAttachment) {
    // ImageBlock: { type: 'image', attachment: ImageAttachmentRef }
    blocks.push({ type: 'image', attachment })
  }
  let text
  try {
    text = JSON.stringify(withoutAttachment(value), null, 2)
  } catch {
    text = String(summary || '[unserializable image result]')
  }
  if (!hasAttachment && summary.length > 0) {
    text = `${summary}\n${text}`
  } else if (!hasAttachment) {
    text = `[image unavailable]\n${text}`
  }
  blocks.push({ type: 'text', text })
  return blocks
}

/**
 * Describe an image result for the text companion block.
 * @param {object} value - tool value with `attachment` when the image was saved
 * @param {string} kind - human label, e.g. "Desktop screenshot"
 */
export function describeImage(value, kind) {
  const attachment = value?.attachment
  if (!attachment || typeof attachment !== 'object') {
    return `${kind}: image unavailable${value?.image_error ? ` (${value.image_error})` : ''}`
  }
  const mediaType = typeof attachment.mediaType === 'string' ? attachment.mediaType : 'image'
  const width = Number.isFinite(attachment.width) ? attachment.width : value.width
  const height = Number.isFinite(attachment.height) ? attachment.height : value.height
  const dimensions = Number.isFinite(width) && Number.isFinite(height) ? ` ${width}x${height} px` : ''
  const locked = value.session_locked === true ? ' — the Windows session is locked' : ''
  return `${kind}: attached ${mediaType}${dimensions}${locked}`
}
