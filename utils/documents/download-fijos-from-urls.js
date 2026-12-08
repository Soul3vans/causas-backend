#!/usr/bin/env node
'use strict'

/**
 * download-fijos-from-urls.js
 *
 * PRUEBA MANUAL de extremo a extremo del descargador: toma las URLs de los
 * documentos fijos (Texto Demanda, Certificado de Envío, Ebook) y los guarda
 * de verdad en  documents/<tribunalId>/<ROL>/fijos/  usando el mismo
 * descargador y manifest que usará el flujo real.
 *
 * Uso (cada token se usa UNA sola vez por ejecución):
 *   node scripts/download-fijos-from-urls.js --tribunal 273 --rol C-21503-2024 "<URL1>" "<URL2>" "<URL3>"
 *
 * Re-ejecutarlo con los mismos documentos ya descargados los omite (manifest).
 * Opcional: DOCUMENTS_DIR=/otra/ruta para cambiar la raíz de documents/.
 */

const path = require('node:path')
const { buildDocumentUrl, createDocumentDownloader, BASE_URL } = require('../utils/documents/document-downloader')
const { toDownloadItems, KNOWN } = require('../utils/documents/fijos-parser')
const M = require('../utils/documents/document-manifest')
const { createPathGuard } = require('../utils/documents/safe-paths')

/** URL completa → item de descarga de un documento fijo (valida todo). */
function itemFromUrl (raw) {
  const url = new URL(raw)
  if (url.origin !== new URL(BASE_URL).origin) throw new Error('URL de otro origen')
  const params = [...url.searchParams.entries()]
  if (params.length !== 1) throw new Error('se esperaba exactamente un parámetro (el token)')
  const [field, token] = params[0]
  const action = url.pathname.replace(/^\//, '')
  buildDocumentUrl(BASE_URL, { action, field, token }) // lista blanca; lanza si no cumple

  const known = KNOWN[action.split('/').pop()]
  if (!known || known.field !== field) throw new Error('documento fijo no reconocido (demanda, certificado o ebook)')
  return toDownloadItems([{ name: known.name, action, field, token }])[0]
}

/**
 * Lee el claim `exp` (segundos) del JWT sin verificar la firma: solo sirve
 * para avisar que el token ya venció. Devuelve null si no se puede leer.
 */
function tokenExpiry (token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return Number.isFinite(payload.exp) ? new Date(payload.exp * 1000) : null
  } catch {
    return null
  }
}

function parseArgs (argv) {
  const out = { urls: [] }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tribunal') out.tribunalId = argv[++i]
    else if (argv[i] === '--rol') out.rol = argv[++i]
    else out.urls.push(argv[i])
  }
  return out
}

async function main () {
  const { tribunalId, rol, urls } = parseArgs(process.argv.slice(2))
  if (!tribunalId || !rol || urls.length === 0) {
    console.error('Uso: node scripts/download-fijos-from-urls.js --tribunal <id> --rol <ROL> "<URL>" ...')
    process.exit(2)
  }

  const guard = createPathGuard(process.env.DOCUMENTS_DIR)
  const dir = guard.caseDir(tribunalId, rol)
  const items = urls.map(itemFromUrl)

  const expired = items.filter(i => { const exp = tokenExpiry(i.token); return exp && exp.getTime() < Date.now() })
  if (expired.length) {
    for (const i of expired) console.error(`❌ ${i.key}: token vencido el ${tokenExpiry(i.token).toISOString()}. Copia una URL nueva desde el portal.`)
    process.exit(2)
  }

  const { manifest } = await M.loadManifest(path.join(dir, 'manifest.json'), { tribunalId: String(tribunalId), rol })
  const downloader = createDocumentDownloader({ root: process.env.DOCUMENTS_DIR })
  const stale = await downloader.reconcile({ tribunalId, rol, manifest })
  if (stale.length) console.log(`Archivos faltantes o alterados, se vuelven a bajar: ${stale.join(', ')}`)
  const plan = M.planSync(manifest, items, null)
  console.log(`Carpeta: ${dir}`)
  console.log(`Ya descargados (omitidos): ${plan.alreadyDone.length} · por descargar: ${plan.toDownload.length}`)

  const result = await downloader.downloadAll({ tribunalId, rol, items: plan.toDownload, manifest })

  for (const key of result.done) {
    const e = manifest.entries[key]
    console.log(`✅ ${e.relPath}  (${(e.bytes / 1024 / 1024).toFixed(2)} MB)`)
  }
  for (const f of result.failed) {
    console.log(`❌ ${f.key}: ${f.code}`)
    console.log(`   detalle: ${manifest.entries[f.key]?.lastError ?? 'n/a'}`) // sin token: el manifest lo filtra
  }
  process.exit(result.complete ? 0 : 1)
}

if (require.main === module) {
  main().catch((error) => { console.error(`Error: ${error.message}`); process.exit(2) })
}

module.exports = { itemFromUrl, tokenExpiry }
