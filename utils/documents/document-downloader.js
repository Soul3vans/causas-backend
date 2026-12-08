'use strict'

/**
 * document-downloader.js  (Bloque A · componente 5)
 *
 * Descarga una lista de items (ya planificados por planSync) a disco:
 *  - HTTP directo con el token del item (sin navegador). El `fetch` es
 *    inyectable: si la prueba sin cookies falla, se enchufa una variante
 *    que descargue desde el contexto de la página sin tocar el resto.
 *  - Escritura en streaming a <archivo>.part → validación → rename atómico.
 *    Nunca queda un archivo a medias ni un HTML guardado como .pdf.
 *  - Solo URLs del mismo origen y de /ADIR_871/civil/documentos/.
 *  - Redirecciones manuales, máx. 3 y siempre al mismo origen.
 *  - Cada resultado se registra en el manifest y se guarda en disco.
 */

const crypto = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')
const { ALLOWED_ACTION, TOKEN } = require('./historial-parser')
const { createPathGuard } = require('./safe-paths')
const { recordDone, recordFailure, dropEntries, saveManifest } = require('./document-manifest')

// ─────────────── AJUSTABLES ───────────────
/** Tamaño máximo por archivo. 200 MB por ahora; revisar/ajustar aquí si hace falta. */
const MAX_FILE_BYTES = 200 * 1024 * 1024
/** Descargas simultáneas por causa. 2 por ahora; subir o bajar aquí para probar. */
const DOWNLOAD_CONCURRENCY = 2
/** Tiempo máximo TOTAL por archivo (el ebook puede tardar). */
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000
/** Pausa tras cada descarga dentro de cada "carril" (cortesía con el portal). */
const PAUSE_BETWEEN_MS = 500
/** Reintentos con la MISMA URL (el token sirve hasta su vencimiento, ~1 h) solo ante fallos transitorios. */
const DOWNLOAD_RETRIES = 2
/** Espera base entre reintentos (se multiplica por el nº de intento). */
const RETRY_DELAY_MS = 3000
// ──────────────────────────────────────────

const BASE_URL = 'https://oficinajudicialvirtual.pjud.cl/'
const DOCS_PATH_PREFIX = '/ADIR_871/civil/documentos/'
const FIELD_NAME = /^[A-Za-z]{1,32}$/
const MAX_REDIRECTS = 3
const PDF_MAGIC = Buffer.from('%PDF-')
const HEAD_BYTES = 1024
const MAX_PDF_PREFIX = 64 // espacios/BOM tolerados antes de %PDF-

class DownloadError extends Error {
  /** @param {'INVALID_URL'|'HTTP_STATUS'|'NOT_PDF'|'TOO_LARGE'|'TIMEOUT'|'REDIRECT'|'NETWORK'|'PATH'|'IO'} code */
  constructor (code, message, extra = {}) {
    super(message)
    this.name = 'DownloadError'
    this.code = code
    Object.assign(this, extra)
  }
}

/** Fallos que vale la pena reintentar con la misma URL. */
function isRetryable (error) {
  if (!(error instanceof DownloadError)) return false
  if (error.code === 'NETWORK' || error.code === 'TIMEOUT') return true
  return error.code === 'HTTP_STATUS' && (error.status >= 500 || error.status === 429)
}

/**
 * ¿El inicio del cuerpo es un PDF? Tolera hasta 64 bytes de espacios/BOM
 * antes de "%PDF-" (PHP suele anteponer saltos de línea).
 * @returns {'ok'|'bad'|'more'}
 */
function checkPdfHead (head, final) {
  let i = 0
  while (i < head.length && i <= MAX_PDF_PREFIX) {
    const b = head[i]
    const bom = i === 0 && head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf
    if (bom) { i += 3; continue }
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) { i++; continue }
    break
  }
  if (i > MAX_PDF_PREFIX) return 'bad'
  const rest = head.subarray(i, i + PDF_MAGIC.length)
  if (rest.length < PDF_MAGIC.length) return final ? 'bad' : 'more'
  return rest.equals(PDF_MAGIC) ? 'ok' : 'bad'
}

/** Descripción segura del inicio del cuerpo, para diagnosticar NOT_PDF. */
function describeHead (head, contentType) {
  const text = Buffer.from(head.subarray(0, 40)).toString('latin1').replace(/[^\x20-\x7e]/g, '.')
  return `content-type=${contentType || 'n/a'}; inicio="${text}"`
}

/** Arma la URL final validando lista blanca. Nunca incluye datos fuera de action/campo/token. */
function buildDocumentUrl (baseUrl, { action, field, token }) {
  if (!ALLOWED_ACTION.test(action || '') || !FIELD_NAME.test(field || '') || !TOKEN.test(token || '')) {
    throw new DownloadError('INVALID_URL', 'action, campo o token fuera de la lista blanca')
  }
  const base = new URL(baseUrl)
  const url = new URL(action, base)
  url.searchParams.set(field, token)
  if (url.origin !== base.origin || !url.pathname.startsWith(DOCS_PATH_PREFIX)) {
    throw new DownloadError('INVALID_URL', 'URL fuera del origen o carpeta permitidos')
  }
  return url
}

/** GET con timeout y redirecciones manuales restringidas al mismo origen. */
async function fetchWithGuards (fetchImpl, url, { timeoutMs, signal }) {
  let current = url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let response
    try {
      response = await fetchImpl(current.toString(), { method: 'GET', redirect: 'manual', signal })
    } catch (error) {
      if (signal.aborted) throw new DownloadError('TIMEOUT', `sin completar en ${timeoutMs}ms`)
      throw new DownloadError('NETWORK', error.cause?.code || error.name || 'error de red')
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location')
      let next
      try { next = new URL(location, current) } catch { throw new DownloadError('REDIRECT', 'Location inválido') }
      if (next.origin !== url.origin) throw new DownloadError('REDIRECT', 'redirección a otro origen')
      current = next
      continue
    }
    return response
  }
  throw new DownloadError('REDIRECT', 'demasiadas redirecciones')
}

/**
 * Descarga un item a `target`. Devuelve { sha256, bytes }.
 * Lanza DownloadError; no deja archivos .part ni destino parcial.
 */
async function downloadOne (item, target, options) {
  const { fetchImpl, baseUrl, maxBytes, timeoutMs } = options
  const url = buildDocumentUrl(baseUrl, item)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const part = `${target}.part`
  let handle = null

  try {
    const response = await fetchWithGuards(fetchImpl, url, { timeoutMs, signal: controller.signal })
    if (response.status !== 200) throw new DownloadError('HTTP_STATUS', `HTTP ${response.status}`, { status: response.status })

    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new DownloadError('TOO_LARGE', `content-length ${declared} > ${maxBytes}`)
    }
    if (!response.body) throw new DownloadError('NOT_PDF', 'respuesta sin cuerpo')

    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.rm(part, { force: true }) // resto de una ejecución interrumpida
    handle = await fs.open(part, 'wx')

    const hash = crypto.createHash('sha256')
    const contentType = response.headers.get('content-type')
    let bytes = 0
    let head = Buffer.alloc(0)
    let verdict = 'more'

    try {
      for await (const chunk of response.body) {
        bytes += chunk.length
        if (bytes > maxBytes) throw new DownloadError('TOO_LARGE', `supera ${maxBytes} bytes`)
        if (verdict === 'more') {
          head = Buffer.concat([head, chunk]).subarray(0, HEAD_BYTES)
          verdict = checkPdfHead(head, false)
          if (verdict === 'bad') throw new DownloadError('NOT_PDF', describeHead(head, contentType))
        }
        hash.update(chunk)
        await handle.write(chunk)
      }
    } catch (error) {
      if (error instanceof DownloadError) throw error
      if (controller.signal.aborted) throw new DownloadError('TIMEOUT', `sin completar en ${timeoutMs}ms`)
      throw new DownloadError('NETWORK', error.cause?.code || error.name || 'error leyendo la respuesta')
    }

    if (verdict === 'more' && checkPdfHead(head, true) !== 'ok') {
      throw new DownloadError('NOT_PDF', describeHead(head, contentType))
    }

    await handle.close()
    handle = null
    await fs.rename(part, target)
    return { sha256: hash.digest('hex'), bytes }
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    await fs.rm(part, { force: true }).catch(() => {})
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * @param {object} [config]
 * @param {string} [config.root]  raíz de documents/ (por defecto la del proyecto)
 */
function createDocumentDownloader ({
  root,
  fetchImpl = globalThis.fetch,
  baseUrl = BASE_URL,
  maxBytes = MAX_FILE_BYTES,
  concurrency = DOWNLOAD_CONCURRENCY,
  timeoutMs = REQUEST_TIMEOUT_MS,
  pauseMs = PAUSE_BETWEEN_MS,
  retries = DOWNLOAD_RETRIES,
  retryDelayMs = RETRY_DELAY_MS,
  logger = console
} = {}) {
  const guard = createPathGuard(root)

  /**
   * @param {{tribunalId: string|number, rol: string, items: Array, manifest: object}} args
   *   items: salida de planSync().toDownload (con action/field/token)
   * @returns {Promise<{done: string[], failed: Array<{key, code}>, complete: boolean}>}
   */
  async function downloadAll ({ tribunalId, rol, items, manifest }) {
    const dir = guard.caseDir(tribunalId, rol)
    // Si la carpeta de la causa (o un ancestro) es un enlace simbólico, ni los
    // PDF ni el manifest deben escribirse a través de él: se aborta todo.
    await guard.assertNoSymlink(dir)
    const manifestPath = path.join(dir, 'manifest.json')
    const done = []
    const failed = []

    // Guardados del manifest en serie (dos carriles comparten el mismo objeto).
    let saveChain = Promise.resolve()
    const persist = () => {
      saveChain = saveChain.then(() => saveManifest(manifestPath, manifest)).catch(
        (e) => logger.warn(`⚠️ no se pudo guardar manifest de ${rol}: ${e.message}`))
      return saveChain
    }

    let next = 0
    async function lane () {
      while (next < items.length) {
        const item = items[next++]
        try {
          const target = guard.resolveInCase(dir, item.relPath)
          await guard.assertNoSymlink(target)
          let result
          for (let attempt = 0; ; attempt++) {
            try {
              result = await downloadOne(item, target, { fetchImpl, baseUrl, maxBytes, timeoutMs })
              break
            } catch (error) {
              if (attempt >= retries || !isRetryable(error)) throw error
              logger.warn(`🔁 ${rol} ${item.key}: ${error.code}, reintento ${attempt + 1}/${retries}`)
              await new Promise(r => setTimeout(r, retryDelayMs * (attempt + 1)))
            }
          }
          recordDone(manifest, item, result)
          done.push(item.key)
        } catch (error) {
          const code = error.code && error instanceof DownloadError ? error.code
            : error.name === 'PathSecurityError' ? 'PATH' : 'IO'
          recordFailure(manifest, item, `${code}: ${error.message}`)
          failed.push({ key: item.key, code })
          logger.warn(`⚠️ ${rol} ${item.key}: ${code}`)
        }
        await persist()
        if (pauseMs > 0 && next < items.length) await new Promise(r => setTimeout(r, pauseMs))
      }
    }

    const lanes = Math.max(1, Math.min(concurrency, items.length || 1))
    await Promise.all(Array.from({ length: lanes }, lane))
    await saveChain
    return { done, failed, complete: failed.length === 0 }
  }

  /**
   * El manifest solo vale si el archivo sigue en disco. Quita las entradas
   * DONE cuyo archivo falta o cambió de tamaño, para que se vuelvan a bajar
   * (p. ej. si alguien borró un PDF a mano).
   * @returns {Promise<string[]>} claves descartadas
   */
  async function reconcile ({ tribunalId, rol, manifest }) {
    const dir = guard.caseDir(tribunalId, rol)
    await guard.assertNoSymlink(dir)
    const stale = []
    for (const [key, entry] of Object.entries(manifest.entries)) {
      if (entry.status !== 'DONE') continue
      try {
        const stat = await fs.stat(guard.resolveInCase(dir, entry.relPath))
        if (!stat.isFile() || stat.size !== entry.bytes) stale.push(key)
      } catch {
        stale.push(key)
      }
    }
    if (stale.length) dropEntries(manifest, stale)
    return stale
  }

  return { downloadAll, reconcile }
}

module.exports = {
  MAX_FILE_BYTES,
  DOWNLOAD_CONCURRENCY,
  REQUEST_TIMEOUT_MS,
  PAUSE_BETWEEN_MS,
  DOWNLOAD_RETRIES,
  RETRY_DELAY_MS,
  BASE_URL,
  DownloadError,
  buildDocumentUrl,
  checkPdfHead,
  downloadOne,
  createDocumentDownloader
}
