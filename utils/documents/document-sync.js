'use strict'

/**
 * document-sync.js  (Bloque A · componente 7a — orquestador)
 *
 * Aplica las reglas acordadas para una causa, sin depender del navegador:
 *
 *  1. Fijos (demanda, certificado, anexos de la causa): se descargan UNA vez.
 *  2. Ebook: se vuelve a descargar solo si cambió el historial (huella).
 *  3. Historial: solo Doc y Anexo de filas dentro de la ventana.
 *  4. Sin cambios en el historial y sin pendientes → NO se abre ninguna
 *     carpeta ni se descarga nada ("solo notificar").
 *  5. Poda de lo que quedó fuera de la ventana, al final y solo si todo
 *     se completó. prune: 'off' | 'dry-run' | 'on'.
 *
 * El acceso a la página se inyecta con `source` (adaptador), de modo que
 * esta lógica se prueba con HTML de fixtures:
 *   source.getHistorialHtml()            → HTML de la tabla Historia
 *   source.getFijosHtml()                → HTML de la tabla de documentos fijos
 *   source.getAnexosCausaHtml(token)     → HTML del modal "Anexo de la Causa"
 *   source.getAnexosSolicitudHtml(token) → HTML del modal "Anexo Solicitud"
 */

const path = require('node:path')
const { parseHistorial, computeHistoryFingerprint } = require('./historial-parser')
const { computeWindow, isWithinWindow } = require('./window-calculator')
const { parseFijos, toDownloadItems } = require('./fijos-parser')
const { parseAnexoModal, toSolicitudItems, toCausaItems } = require('./anexo-modal-parser')
const M = require('./document-manifest')
const { createPathGuard } = require('./safe-paths')
const { createDocumentDownloader } = require('./document-downloader')
const { createDocumentPruner } = require('./document-pruner')

const isAnexoCausaKey = (key) => key.startsWith('fijo:anexo-causa:')

function createDocumentSync ({ root, downloader, pruner, logger = console, downloaderOptions = {} } = {}) {
  const guard = createPathGuard(root)
  const dl = downloader || createDocumentDownloader({ root, logger, ...downloaderOptions })
  const pr = pruner || createDocumentPruner({ root, logger })

  /**
   * @returns {Promise<object>} resumen; action ∈ 'no-changes' | 'synced' | 'aborted'
   */
  async function sync ({ tribunalId, rol, source, prune = 'off', now }) {
    const ident = { tribunalId: String(tribunalId), rol: String(rol) }
    const dir = guard.caseDir(ident.tribunalId, ident.rol)
    await guard.assertNoSymlink(dir)
    const manifestPath = path.join(dir, 'manifest.json')
    const warnings = []

    const { manifest, recovered } = await M.loadManifest(manifestPath, ident)
    if (recovered) warnings.push('manifest corrupto: se apartó y se parte de cero')
    manifest.meta = manifest.meta || {}
    const stale = await dl.reconcile({ ...ident, manifest })

    // ---- lectura y análisis (barato: la causa ya está abierta) ----
    const { rows, warnings: historialWarnings } = parseHistorial(await source.getHistorialHtml())
    warnings.push(...historialWarnings)
    if (rows.length === 0) {
      // Una página rota jamás debe traducirse en descargar, cambiar o podar.
      return { action: 'aborted', reason: 'historial vacío o ilegible', warnings }
    }
    const fijos = parseFijos(await source.getFijosHtml())
    warnings.push(...fijos.warnings)

    const fingerprint = computeHistoryFingerprint(rows)
    const window = computeWindow(rows.map(r => r.fecTramite), { now })

    // ---- ¿hay algo que hacer? ----
    const ebook = manifest.entries['fijo:ebook']
    const historyChanged = !(ebook && ebook.status === 'DONE' && ebook.historyFingerprint === fingerprint)
    const hasPending = Object.values(manifest.entries).some(e => e.status !== 'DONE')
    if (stale.some(isAnexoCausaKey) || Object.entries(manifest.entries).some(([k, e]) => isAnexoCausaKey(k) && e.status !== 'DONE')) {
      manifest.meta.anexosCausaListed = false // hay que volver a listar para obtener tokens nuevos
    }
    // Los anexos de la causa cambian con el tiempo: re-listar siempre que haya
    // cambios reales. El flag `anexosCausaListed` solo evita el re-listado en
    // la rama `no-changes`, donde ya sabemos que nada cambió.
    const needsAnexosCausa = manifest.meta.anexosCausaListed !== true || historyChanged || hasPending || stale.length > 0

    if (!historyChanged && !hasPending && !needsAnexosCausa && stale.length === 0) {
      // Sin cambios no se abre ninguna carpeta ni se descarga. La poda solo mira
      // el manifest y la ventana, así que puede ejecutarse igual si se pidió
      // (p. ej. al pasar de 'dry-run' a 'on' sin que haya cambios nuevos).
      let pruned = null
      if (prune !== 'off') {
        pruned = await pr.prune({ ...ident, manifest, plan: M.planSync(manifest, [], window), dryRun: prune !== 'on' })
      }
      return { action: 'no-changes', historyChanged: false, fingerprint, window: isoWindow(window), pruned, warnings }
    }

    // ---- lista de documentos deseados ----
    const desired = [...toDownloadItems(fijos.docs, { historyFingerprint: fingerprint })]
    let listingErrors = 0
    let listedAnexosCausa = false

    if (needsAnexosCausa && fijos.anexosCausaToken) {
      try {
        const parsed = parseAnexoModal(await source.getAnexosCausaHtml(fijos.anexosCausaToken))
        warnings.push(...parsed.warnings)
        desired.push(...toCausaItems(parsed.items))
        listedAnexosCausa = true
      } catch (error) {
        listingErrors++
        warnings.push(`anexos de la causa: no se pudo listar (${error.message})`)
      }
    } else if (needsAnexosCausa) {
      listedAnexosCausa = true // la causa no tiene carpeta de anexos
    }

    const inWindow = window ? rows.filter(r => isWithinWindow(r.fecTramite, window)) : []
    for (const row of inWindow) {
      const fecha = row.fecTramite.toISODate()
      row.docs.forEach((d, i) => desired.push({
        key: d.key,
        group: 'historial',
        kind: d.kind,
        fecha,
        relPath: M.buildRelPath({ group: 'historial', rowKey: row.rowKey, kind: d.kind, index: i, fecha }),
        action: d.action,
        field: d.field,
        token: d.token
      }))

      let offset = 0
      for (const anexo of row.anexos) {
        try {
          const parsed = parseAnexoModal(await source.getAnexosSolicitudHtml(anexo.token))
          warnings.push(...parsed.warnings)
          const items = parsed.items.map(it => ({ ...it, index: it.index + offset }))
          offset += parsed.items.length
          desired.push(...toSolicitudItems({ rowKey: row.rowKey, rowFecha: fecha, items }))
        } catch (error) {
          listingErrors++
          warnings.push(`fila ${row.rowKey}: no se pudo listar sus anexos (${error.message})`)
        }
      }
    }

    // ---- descarga ----
    const plan = M.planSync(manifest, desired, window)
    const downloaded = await dl.downloadAll({ ...ident, items: plan.toDownload, manifest })
    if (listedAnexosCausa) manifest.meta.anexosCausaListed = true
    await M.saveManifest(manifestPath, manifest)

    // ---- poda (al final, y solo con todo completo) ----
    let pruned = null
    if (prune !== 'off') {
      const pruneEligible = M.planSync(manifest, desired, window)
      pruneEligible.complete = pruneEligible.complete && listingErrors === 0
      pruned = await pr.prune({ ...ident, manifest, plan: pruneEligible, dryRun: prune !== 'on' })
    }

    return {
      action: 'synced',
      historyChanged,
      fingerprint,
      window: isoWindow(window),
      downloaded: downloaded.done,
      failed: downloaded.failed,
      alreadyDone: plan.alreadyDone.length,
      complete: downloaded.complete && listingErrors === 0,
      pruned,
      warnings
    }
  }

  return { sync }
}

const isoWindow = (w) => (w ? { start: w.start.toISODate(), end: w.end.toISODate() } : null)

module.exports = { createDocumentSync }
