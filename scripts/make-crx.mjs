#!/usr/bin/env node
/**
 * Build a signed Chrome CRX3 package for the DSH Browser Bridge extension.
 *
 * Chrome rejects an unsigned .crx ("CRX_HEADER_INVALID"), so the payload zip
 * produced by `build.sh extension` is wrapped in a CRX3 container signed with a
 * persistent RSA-2048 key. The extension ID is derived from that key: keeping
 * the key file stable keeps the ID stable across rebuilds.
 *
 * Usage:
 *   node scripts/make-crx.mjs [--zip build/dsh-browser-bridge.zip]
 *                             [--out build/dsh-browser-bridge.crx]
 *                             [--key .secrets/crx/dsh-browser-bridge.pem]
 *
 * The key can also be given with CRX_KEY. Never commit the private key.
 *
 * The key file is created on first run (mode 0600) under `.secrets/` (ignored by
 * git). Keep it to re-sign future builds with the same extension ID; official
 * release builds use a separately stored signing key, so contributor builds have a different ID.
 *
 * Format reference (CRX3):
 *   "Cr24" | version(u32le = 3) | header-length(u32le) | header | zip payload
 *   header = CrxFileHeader { sha256_with_rsa [AsymmetricKeyProof{public_key,
 *            signature}], signed_header_data (SignedData{crx_id}) }
 *   signature = RSA-SHA256 over b"CRX3 SignedData\0" + u32le(len(signed)) +
 *               signed + zip payload
 *   crx_id = sha256(public_key)[0..16]
 */

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

/** Parse `--flag value` pairs with defaults. */
function parseArgs(argv) {
  const options = {
    zip: path.join(ROOT, 'build', 'dsh-browser-bridge.zip'),
    out: path.join(ROOT, 'build', 'dsh-browser-bridge.crx'),
    key: process.env.CRX_KEY !== undefined
      ? path.resolve(process.env.CRX_KEY)
      : path.join(ROOT, '.secrets', 'crx', 'dsh-browser-bridge.pem'),
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (flag === '--zip' && value) { options.zip = path.resolve(value); index += 1 } else if (flag === '--out' && value) { options.out = path.resolve(value); index += 1 } else if (flag === '--key' && value) { options.key = path.resolve(value); index += 1 }
  }
  return options
}

/** Unsigned varint. */
function varint(value) {
  const bytes = []
  let rest = value
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80)
    rest = Math.floor(rest / 128)
  }
  bytes.push(rest)
  return Buffer.from(bytes)
}

/** A length-delimited protobuf field. */
function field(number, value) {
  const tag = varint((number << 3) | 2)
  return Buffer.concat([tag, varint(value.length), value])
}

/** u32 little-endian. */
function u32(value) {
  const buffer = Buffer.alloc(4)
  buffer.writeUInt32LE(value >>> 0, 0)
  return buffer
}

/** Read one varint from a buffer; returns [value, nextOffset]. */
function readVarint(buffer, offset) {
  let result = 0
  let shift = 0
  let cursor = offset
  for (;;) {
    if (cursor >= buffer.length) throw new Error('crx: truncated varint')
    const byte = buffer[cursor]
    cursor += 1
    result |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return [result >>> 0, cursor]
    shift += 7
    if (shift > 35) throw new Error('crx: varint too long')
  }
}

/**
 * Minimal protobuf reader for the CRX header shapes we emit.
 * @returns {{ proofs: Array<{publicKey: Buffer, signature: Buffer}>, signedHeaderData: Buffer | null }}
 */
function parseHeader(header) {
  const proofs = []
  let signedHeaderData = null
  let offset = 0
  while (offset < header.length) {
    const [tag, afterTag] = readVarint(header, offset)
    const number = tag >>> 3
    const wireType = tag & 7
    if (wireType !== 2) throw new Error(`crx: unexpected wire type ${wireType}`)
    const [length, afterLength] = readVarint(header, afterTag)
    const value = header.subarray(afterLength, afterLength + length)
    if (value.length !== length) throw new Error('crx: truncated field')
    offset = afterLength + length
    if (number === 2) {
      let innerOffset = 0
      const proof = {}
      while (innerOffset < value.length) {
        const [innerTag, innerAfterTag] = readVarint(value, innerOffset)
        const [innerLength, innerAfterLength] = readVarint(value, innerAfterTag)
        const innerValue = value.subarray(innerAfterLength, innerAfterLength + innerLength)
        innerOffset = innerAfterLength + innerLength
        if ((innerTag >>> 3) === 1) proof.publicKey = innerValue
        else if ((innerTag >>> 3) === 2) proof.signature = innerValue
      }
      proofs.push(proof)
    } else if (number === 10000) {
      signedHeaderData = value
    }
  }
  return { proofs, signedHeaderData }
}

/** Parse SignedData { crx_id = 1 }. */
function parseSignedData(buffer) {
  const offset = 0
  const [tag, afterTag] = readVarint(buffer, offset)
  if (tag >>> 3 !== 1) throw new Error('crx: SignedData without crx_id')
  const [length, afterLength] = readVarint(buffer, afterTag)
  return buffer.subarray(afterLength, afterLength + length)
}

/**
 * Read one file out of a zip payload (stored or deflate) through its central
 * directory. Used only to prove the embedded payload is a real extension zip.
 */
function readZipEntry(zip, name) {
  const eocdSignature = 0x06054b50
  let eocd = -1
  for (let offset = zip.length - 22; offset >= 0; offset -= 1) {
    if (zip.readUInt32LE(offset) === eocdSignature) { eocd = offset; break }
  }
  if (eocd < 0) throw new Error('crx: zip end record not found')
  const entryCount = zip.readUInt16LE(eocd + 10)
  let cursor = zip.readUInt32LE(eocd + 16)
  for (let index = 0; index < entryCount; index += 1) {
    if (zip.readUInt32LE(cursor) !== 0x02014b50) throw new Error('crx: bad central directory')
    const method = zip.readUInt16LE(cursor + 10)
    const compressedSize = zip.readUInt32LE(cursor + 20)
    const nameLength = zip.readUInt16LE(cursor + 28)
    const extraLength = zip.readUInt16LE(cursor + 30)
    const commentLength = zip.readUInt16LE(cursor + 32)
    const localOffset = zip.readUInt32LE(cursor + 42)
    const entryName = zip.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8')
    cursor += 46 + nameLength + extraLength + commentLength
    if (entryName !== name) continue
    if (zip.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('crx: bad local header')
    const localNameLength = zip.readUInt16LE(localOffset + 26)
    const localExtraLength = zip.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const raw = zip.subarray(dataStart, dataStart + compressedSize)
    if (method === 0) return raw
    if (method === 8) return inflateRawSync(raw)
    throw new Error(`crx: unsupported zip method ${method}`)
  }
  throw new Error(`crx: zip entry ${name} not found`)
}

/** Display form of a CRX id: hex nibble 0..15 maps to 'a'..'p'. */
function extensionIdOf(crxId) {
  return Buffer.from(crxId).toString('hex').split('').map(nibble => String.fromCharCode('a'.charCodeAt(0) + Number.parseInt(nibble, 16))).join('')
}

/** Load the persistent private key, generating one on first use. */
function loadKey(keyFile) {
  if (!existsSync(keyFile)) {
    mkdirSync(path.dirname(keyFile), { recursive: true })
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    console.log(`[crx] generated signing key: ${keyFile}`)
  }
  const privateKey = createPrivateKey(readFileSync(keyFile, 'utf8'))
  const publicKey = createPublicKey(privateKey)
  return { privateKey, publicKeyDer: publicKey.export({ type: 'spki', format: 'der' }) }
}

/** Build the CRX3 bytes and verify the container before writing it. */
function buildCrx(zip, { privateKey, publicKeyDer }) {
  const crxId = createHash('sha256').update(publicKeyDer).digest().subarray(0, 16)
  const signedHeaderData = field(1, crxId) // SignedData { crx_id }
  const signaturePayload = Buffer.concat([
    Buffer.from('CRX3 SignedData\x00', 'binary'),
    u32(signedHeaderData.length),
    signedHeaderData,
    zip,
  ])
  const signature = sign('sha256', signaturePayload, privateKey)
  const proof = Buffer.concat([field(1, publicKeyDer), field(2, signature)])
  const header = Buffer.concat([field(2, proof), field(10000, signedHeaderData)])
  const crx = Buffer.concat([Buffer.from('Cr24', 'binary'), u32(3), u32(header.length), header, zip])

  // ---- self-check: magic, version, signature, crx_id, payload ----
  if (crx.subarray(0, 4).toString('binary') !== 'Cr24') throw new Error('crx: bad magic')
  if (crx.readUInt32LE(4) !== 3) throw new Error('crx: bad version')
  const headerLength = crx.readUInt32LE(8)
  const parsed = parseHeader(crx.subarray(12, 12 + headerLength))
  const payload = crx.subarray(12 + headerLength)
  if (!payload.equals(zip)) throw new Error('crx: payload does not match the input zip')
  if (parsed.proofs.length !== 1 || parsed.signedHeaderData === null) throw new Error('crx: incomplete header')
  const parsedId = parseSignedData(parsed.signedHeaderData)
  if (!parsedId.equals(crxId)) throw new Error('crx: signed crx_id mismatch')
  const verified = verify(
    'sha256',
    Buffer.concat([
      Buffer.from('CRX3 SignedData\x00', 'binary'),
      u32(parsed.signedHeaderData.length),
      parsed.signedHeaderData,
      payload,
    ]),
    { key: parsed.proofs[0].publicKey, format: 'der', type: 'spki' },
    parsed.proofs[0].signature,
  )
  if (!verified) throw new Error('crx: signature does not verify')
  const manifest = JSON.parse(readZipEntry(zip, 'manifest.json').toString('utf8'))
  if (typeof manifest.version !== 'string' || manifest.manifest_version !== 3) {
    throw new Error('crx: payload manifest is not an MV3 extension')
  }
  return { crx, crxId, manifest, extensionId: extensionIdOf(crxId) }
}

const options = parseArgs(process.argv.slice(2))
const zip = readFileSync(options.zip)
const key = loadKey(options.key)
const result = buildCrx(zip, key)
mkdirSync(path.dirname(options.out), { recursive: true })
writeFileSync(options.out, result.crx)
const digest = createHash('sha256').update(result.crx).digest('hex')
console.log(JSON.stringify({
  crx: options.out,
  bytes: statSync(options.out).size,
  sha256: digest,
  extension_id: result.extensionId,
  extension_version: result.manifest.version,
  key_file: options.key,
  zip: options.zip,
}, null, 2))
