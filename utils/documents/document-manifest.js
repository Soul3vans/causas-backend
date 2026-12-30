'use strict'

/**
 * document-manifest.js  (Bloque A · componente 4)
 *
 * Registro por causa de qué documentos ya se descargaron
 * (<root>/<tribunalId>/<ROL>/manifest.json) y planificador de sincronización.
 *
 * - planSync() es PURO: dice qué descargar, qué ya está y qué podar.
 * - La identidad de un documento es su `key` (folio + tipo + posición),
 *   nunca el token JWT (caduca en ~1 h).
 * - Los archivos "fijo" (demanda, anexos de la causa, certificado, ebook)
 *   NUNCA se podan. Solo se podan los "historial" fuera de ventana.
 * - Un documento fallido queda PENDING/FAILED y se reintenta en la
 *   siguiente sincronización ("deuda pendiente").
 * - La poda solo se habilita cuando complete === true.
 */

const fs = require('node:fs/promises')
const path = require('node:path')
const { isSafeRelPath, safeFileName } = require('./safe-paths')

const MANIFEST_VERSION = 1
const GROUPS = Object.freeze(['fijo', 'historial'])
const STATUSES = Object.freeze(['PENDING', 'DONE', 'FAILED'])

const KEY = /^[A-Za-z0-9#:._-]{1,100}$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const SHA256 = /^[a-f0-9]{64}$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const JWT_LIKE = /eyJ[A-Za-z0-9._-]{10,}/g

class ManifestError extends Error {
  constructor (message) {
    super(message)
    this.name = 'ManifestError'
  }
}

function createManifest ({ tribunalId, rol }) {
  return {
    version: MANIFEST_VERSION,
    tribunalId: String(tribunalId),
    rol: String(rol),
    updatedAt: new Date().toISOString(),
    entries: {}
  }
}

/**
 * Nombre de archivo determinista y sin colisiones: incluye el folio.
 * (El esquema actual parseStringToCode(tramite)_(desc)_(yymmdd)_(i) hace
 * que folios distintos con mismo trámite/fecha se pisen entre sí.)
 *
 * @returns {string} ruta relativa dentro de la carpeta de la causa
 */
function buildRelPath ({ group, rowKey, kind, index = 0, fecha, reference, name, subdir }) {
  if (group === 'fijo') {
    const dir = subdir ? `fijos/${safeFileName(subdir)}` : 'fijos'
    return `${dir}/${safeFileName(name || kind)}.pdf`
  }
  const row = safeFileName(String(rowKey).replace('#', '-'), { maxLength: 20, fallback: 'fila' })
  const padded = /^\d+$/.test(row) ? row.padStart(4, '0') : row
  const folder = `${padded}_${fecha || 'sin-fecha'}`
  const suffix = reference ? `-${safeFileName(reference, { maxLength: 40, fallback: 'ref' })}` : ''
  return `historial/${folder}/${safeFileName(kind)}-${index}${suffix}.pdf`
}

/**
 * @typedef {object} DesiredDoc
 * @property {string} key
 * @property {'fijo'|'historial'} group
 * @property {string} kind
 * @property {string|null} fecha  YYYY-MM-DD (null en los fijos)
 * @property {string} relPath
 */

const toIso = (d) => (d && typeof d.toISODate === 'function' ? d.toISODate() : d)

/**
 * @param {object} manifest
 * @param {DesiredDoc[]} desired
 * @param {{start: object, end: object}|null} window  (luxon) o null
 */
function planSync (manifest, desired, window, { missingKeys = [] } = {}) {
  const missing = missingKeys instanceof Set ? missingKeys : new Set(missingKeys)
  const start = window ? toIso(window.start) : null
  const end = window ? toIso(window.end) : null
  const hasWindow = Boolean(start && end)

  const toDownload = []
  const alreadyDone = []
  const outOfWindow = []

  for (const item of desired) {
    if (item.group === 'historial') {
      // Sin ventana o sin fecha no se puede decidir: no se descarga.
      if (!hasWindow || !item.fecha || item.fecha < start || item.fecha > end) {
        outOfWindow.push(item)
        continue
      }
    }
    const existing = manifest.entries[item.key]
    // Un item con historyFingerprint (el Ebook) solo está al día si se bajó
    // con ESA misma huella del historial; si el historial cambió, se vuelve a bajar.
    const fresh = item.historyFingerprint === undefined ||
      existing?.historyFingerprint === item.historyFingerprint
    if (existing && existing.status === 'DONE' && fresh && !missing.has(item.key)) {
      alreadyDone.push(item)
    } else {
      toDownload.push(item)
    }
  }

  const toPrune = hasWindow
    ? Object.entries(manifest.entries)
      .filter(([, e]) => e.group === 'historial' && e.fecha && (e.fecha < start || e.fecha > end))
      .map(([key, e]) => ({ key, relPath: e.relPath, fecha: e.fecha }))
    : []

  return { toDownload, alreadyDone, outOfWindow, toPrune, complete: toDownload.length === 0 }
}

const cleanError = (message) =>
  String(message ?? 'error').replace(JWT_LIKE, '[token]').slice(0, 300)

function recordDone (manifest, item, { sha256, bytes }, now = new Date()) {
  manifest.entries[item.key] = {
    group: item.group,
    kind: item.kind,
    fecha: item.fecha ?? null,
    relPath: item.relPath,
    status: 'DONE',
    sha256,
    bytes,
    historyFingerprint: item.historyFingerprint ?? null,
    attempts: (manifest.entries[item.key]?.attempts || 0) + 1,
    lastError: null,
    updatedAt: now.toISOString()
  }
  manifest.updatedAt = now.toISOString()
  return manifest.entries[item.key]
}

function recordFailure (manifest, item, error, now = new Date()) {
  const previous = manifest.entries[item.key]
  const timestamp = now.toISOString()

  // Una recuperación fallida no destruye los metadatos de un PDF válido.
  if (previous?.status === 'DONE') {
    previous.attempts = (previous.attempts || 0) + 1
    previous.lastError = cleanError(error)
    previous.lastAttemptAt = timestamp
    manifest.updatedAt = timestamp
    return previous
  }

  manifest.entries[item.key] = {
    group: item.group,
    kind: item.kind,
    fecha: item.fecha ?? null,
    relPath: item.relPath,
    status: 'FAILED',
    sha256: null,
    bytes: 0,
    historyFingerprint: null,
    attempts: (previous?.attempts || 0) + 1,
    lastError: cleanError(error),
    lastAttemptAt: timestamp,
    updatedAt: timestamp
  }
  manifest.updatedAt = timestamp
  return manifest.entries[item.key]
}

function dropEntries (manifest, keys) {
  for (const key of keys) delete manifest.entries[key]
  manifest.updatedAt = new Date().toISOString()
}

// ---------- validación y persistencia ----------

function validateManifest (data, { tribunalId, rol }) {
  const fail = (why) => { throw new ManifestError(`manifest inválido: ${why}`) }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('no es un objeto')
  if (data.version !== MANIFEST_VERSION) fail('versión no soportada')
  if (data.tribunalId !== String(tribunalId) || data.rol !== String(rol)) fail('pertenece a otra causa')
  if (!data.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)) fail('entries')

  for (const [key, e] of Object.entries(data.entries)) {
    if (FORBIDDEN_KEYS.has(key) || !KEY.test(key)) fail(`clave ${key}`)
    if (!e || typeof e !== 'object') fail(`entrada ${key}`)
    if (!GROUPS.includes(e.group)) fail(`group en ${key}`)
    if (!STATUSES.includes(e.status)) fail(`status en ${key}`)
    if (!isSafeRelPath(e.relPath)) fail(`relPath en ${key}`)
    if (e.fecha !== null && !(typeof e.fecha === 'string' && ISO_DATE.test(e.fecha))) fail(`fecha en ${key}`)
    if (e.status === 'DONE' && !(typeof e.sha256 === 'string' && SHA256.test(e.sha256))) fail(`sha256 en ${key}`)
    if (e.historyFingerprint != null && !(typeof e.historyFingerprint === 'string' && SHA256.test(e.historyFingerprint))) fail(`historyFingerprint en ${key}`)
  }
  return data
}

/**
 * Carga el manifest. Si no existe → uno nuevo. Si está corrupto o no
 * corresponde a la causa → se aparta como manifest.corrupt-<ts>.json y se
 * devuelve uno nuevo con recovered=true. Nunca se poda en base a un
 * manifest dudoso: uno nuevo está vacío, así que no tiene nada que podar.
 */
async function loadManifest (filePath, identity) {
  let raw
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { manifest: createManifest(identity), recovered: false }
    throw error
  }
  try {
    return { manifest: validateManifest(JSON.parse(raw), identity), recovered: false }
  } catch (error) {
    const aside = path.join(path.dirname(filePath), `manifest.corrupt-${Date.now()}.json`)
    await fs.rename(filePath, aside)
    return { manifest: createManifest(identity), recovered: true, reason: error.message }
  }
}

/** Escritura atómica: archivo temporal + rename en el mismo directorio. */
async function saveManifest (filePath, manifest) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(tmp, JSON.stringify(manifest, null, 2), 'utf8')
  await fs.rename(tmp, filePath)
}

module.exports = {
  MANIFEST_VERSION,
  ManifestError,
  createManifest,
  buildRelPath,
  planSync,
  recordDone,
  recordFailure,
  dropEntries,
  validateManifest,
  loadManifest,
  saveManifest
}
