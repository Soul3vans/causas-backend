'use strict'

/**
 * document-pruner.js  (Bloque A · componente 6)
 *
 * Elimina de disco los documentos de HISTORIAL que quedaron fuera de la
 * ventana, siguiendo el plan de planSync().toPrune.
 *
 * Reglas de seguridad:
 *  - dryRun es true por defecto: lista lo que borraría, sin tocar nada.
 *  - Solo borra si plan.complete === true (todo lo pendiente ya se descargó).
 *    El llamador decide CUÁNDO: hoy, al terminar una sincronización completa;
 *    en el Bloque B, justo después de enviar el correo.
 *  - Nunca toca el grupo "fijo". Solo rutas bajo historial/.
 *  - La ruta sale de la entrada del manifest (no del plan), se revalida con
 *    safe-paths y no se sigue ningún enlace simbólico.
 *  - Quita carpetas de folio vacías, pero nunca historial/ ni la carpeta de la causa.
 */

const { isSafeRelPath } = require('./safe-paths')
const { dropEntries } = require('./document-manifest')
const { createLocalStorage } = require('./document-storage-local')

function createDocumentPruner ({ root, storage = createLocalStorage({ root }), logger = console } = {}) {
  /**
   * @param {{tribunalId, rol, manifest: object, plan: {toPrune: Array, complete: boolean}, dryRun?: boolean}} args
   * @returns {Promise<{dryRun: boolean, blocked: string|null, deleted: Array, missing: string[], skipped: Array}>}
   */
  async function prune ({ tribunalId, rol, manifest, plan, dryRun = true }) {
    const result = { dryRun, blocked: null, deleted: [], missing: [], skipped: [] }
    const identity = { tribunalId: String(tribunalId), rol: String(rol) }
    await storage.prepareCase(identity)

    if (!plan.complete) {
      result.blocked = 'sincronización incompleta: no se poda hasta que no quede nada pendiente'
      logger.warn(`⏸️ ${rol}: ${result.blocked}`)
      return result
    }

    const removedKeys = []
    for (const { key } of plan.toPrune) {
      const entry = manifest.entries[key]
      if (!entry) { result.skipped.push({ key, reason: 'sin entrada en el manifest' }); continue }
      if (entry.group !== 'historial') { result.skipped.push({ key, reason: 'solo se poda historial' }); continue }
      if (!isSafeRelPath(entry.relPath) || !entry.relPath.startsWith('historial/')) {
        result.skipped.push({ key, reason: 'ruta fuera de historial/' })
        continue
      }

      const found = await storage.stat(identity, entry.relPath)
      if (!found) {
        result.missing.push(key)
        removedKeys.push(key) // el archivo ya no está: la entrada sobra
        continue
      }

      logger.info(`${dryRun ? '🧪 (simulación) borraría' : '🗑️ borrando'} ${rol}/${entry.relPath}`)
      result.deleted.push({ key, relPath: entry.relPath })
      if (dryRun) continue

      await storage.remove(identity, entry.relPath)
      removedKeys.push(key)
    }

    if (!dryRun && removedKeys.length) {
      dropEntries(manifest, removedKeys)
      await storage.saveManifest(identity, manifest)
    }
    return result
  }

  return { prune }
}

module.exports = { createDocumentPruner }
