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

const fs = require('node:fs/promises')
const path = require('node:path')
const { createPathGuard, isSafeRelPath } = require('./safe-paths')
const { dropEntries, saveManifest } = require('./document-manifest')

function createDocumentPruner ({ root, storage, logger = console } = {}) {
  const guard = createPathGuard(root)

  /**
   * @param {{tribunalId, rol, manifest: object, plan: {toPrune: Array, complete: boolean}, dryRun?: boolean}} args
   * @returns {Promise<{dryRun: boolean, blocked: string|null, deleted: Array, missing: string[], skipped: Array}>}
   */
  async function prune ({ tribunalId, rol, manifest, plan, dryRun = true }) {
    const result = { dryRun, blocked: null, deleted: [], missing: [], skipped: [] }
    const dir = guard.caseDir(tribunalId, rol)
    await guard.assertNoSymlink(dir)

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

      const target = guard.resolveInCase(dir, entry.relPath)
      await guard.assertNoSymlink(target)

      let exists = true

     try { await fs.lstat(target) } catch (error) {
        if (error.code === 'ENOENT') exists = false
        else throw error
      }

      if (!exists) {
        console.log('[PRUNER] ENOENT en:', target)
        result.missing.push(key)
        removedKeys.push(key) // el archivo ya no está: la entrada sobra
        continue
      }

      logger.info(`${dryRun ? '🧪 (simulación) borraría' : '🗑️ borrando'} ${rol}/${entry.relPath}`)
      result.deleted.push({ key, relPath: entry.relPath })
      if (dryRun) continue

      await fs.rm(target, { force: true })
      removedKeys.push(key)

      // carpeta de folio vacía → se quita; historial/ y la causa se conservan
      const parent = path.dirname(target)
      if (path.relative(dir, parent) !== 'historial') {
        await fs.rmdir(parent).catch(() => {}) // ENOTEMPTY: aún tiene archivos
      }
    }

    if (!dryRun && removedKeys.length) {
      dropEntries(manifest, removedKeys)
      await saveManifest(path.join(dir, 'manifest.json'), manifest)
    }
    return result
  }

  return { prune }
}

module.exports = { createDocumentPruner }
