'use strict'

/**
 * Elimina únicamente PDFs locales de HISTORIAL fuera de la ventana.
 * Nunca modifica ni elimina entradas del manifiesto central en MongoDB.
 */

const { isSafeRelPath } = require('./safe-paths')
const { createLocalStorage } = require('./document-storage-local')

function createDocumentPruner ({ root, storage = createLocalStorage({ root }), logger = console } = {}) {
  async function prune ({ tribunalId, rol, manifest, plan, dryRun = true }) {
    const result = { dryRun, blocked: null, deleted: [], missing: [], skipped: [] }
    const identity = { tribunalId: String(tribunalId), rol: String(rol) }

    await storage.prepareCase(identity)

    if (!plan.complete) {
      result.blocked = 'sincronización incompleta: no se poda hasta que no quede nada pendiente'
      logger.warn(`⏸️ ${rol}: ${result.blocked}`)
      return result
    }

    for (const { key } of plan.toPrune) {
      const entry = manifest.entries[key]

      if (!entry) {
        result.skipped.push({ key, reason: 'sin entrada en el manifest' })
        continue
      }

      if (entry.group !== 'historial') {
        result.skipped.push({ key, reason: 'solo se poda historial' })
        continue
      }

      if (!isSafeRelPath(entry.relPath) || !entry.relPath.startsWith('historial/')) {
        result.skipped.push({ key, reason: 'ruta fuera de historial/' })
        continue
      }

      const found = await storage.stat(identity, entry.relPath)

      if (!found) {
        result.missing.push(key)
        continue
      }

      if (dryRun) {
        logger.info(`🧪 (simulación) borraría ${rol}/${entry.relPath}`)
        result.deleted.push({ key, relPath: entry.relPath })
        continue
      }

      await storage.remove(identity, entry.relPath)
      logger.info(`🗑️ eliminado ${rol}/${entry.relPath}`)
      result.deleted.push({ key, relPath: entry.relPath })
    }

    return result
  }

  return { prune }
}

module.exports = { createDocumentPruner }
