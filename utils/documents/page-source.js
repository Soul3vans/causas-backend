'use strict'

/**
 * page-source.js  (Bloque A · componente 7b — adaptador de página)
 *
 * Implementa el `source` que consume document-sync usando una Page de
 * Puppeteer (la del TabWorker/ScrapService). Solo LEE HTML: no descarga nada.
 *
 *   getHistorialHtml()            → <table> de la pestaña Historia
 *   getFijosHtml()                → <table class="table-titulos"> (demanda, certificado, ebook…)
 *   getAnexosCausaHtml(token)     → .modal-body de "Anexo de la Causa"
 *   getAnexosSolicitudHtml(token) → .modal-body de "Anexo Solicitud"
 *
 * Seguridad: el token se valida antes de pasarlo a la página y el nombre de
 * la función del portal sale de una constante, nunca de datos externos.
 * Lecturas obsoletas: antes de abrir cada modal se vacían sus filas y solo se
 * devuelve el HTML cuando la cantidad de filas queda estable.
 */

const TOKEN = /^[A-Za-z0-9._-]{10,4096}$/

const SELECTORS = Object.freeze({
  historial: 'div#loadHistCuadernoCiv table',
  fijos: '#modalDetalleCivil table.table-titulos',
  fijosFallback: 'table.table-titulos',
  causa: Object.freeze({ modal: '#modalAnexoCausaCivil', openFn: 'anexoCausaCivil' }),
  solicitud: Object.freeze({ modal: '#modalAnexoSolicitudCivil', openFn: 'anexoSolicitudCivil' })
})

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * @param {{evaluate: Function}} page  Page de Puppeteer (solo se usa evaluate)
 * @param {{timeoutMs?: number, pollMs?: number, closeTimeoutMs?: number}} [options]
 */
function createPageSource (page, { timeoutMs = 20000, pollMs = 250, closeTimeoutMs = 3000 } = {}) {
  const outerHtml = (selector) =>
    page.evaluate((sel) => document.querySelector(sel)?.outerHTML || '', selector)

  async function waitForStableRows (rowsSelector, modal) {
    const deadline = Date.now() + timeoutMs
    let previous = -1
    while (Date.now() < deadline) {
      const count = await page.evaluate((sel) => document.querySelectorAll(sel).length, rowsSelector)
      if (count > 0 && count === previous) return count
      previous = count
      await sleep(pollMs)
    }
    throw new Error(`tiempo agotado esperando las filas de ${modal}`)
  }

  async function closeModal (modal) {
    try {
      await page.evaluate((sel) => document.querySelector(`${sel} .close`)?.click(), modal)
      const deadline = Date.now() + closeTimeoutMs
      while (Date.now() < deadline) {
        const hidden = await page.evaluate((sel) => {
          const el = document.querySelector(sel)
          return !el || window.getComputedStyle(el).display === 'none'
        }, modal)
        if (hidden) return
        await sleep(100)
      }
    } catch {
      // cerrar es "mejor esfuerzo": un fallo aquí no debe ocultar el resultado real
    }
  }

  async function readAnexoModal ({ modal, openFn }, token) {
    if (typeof token !== 'string' || !TOKEN.test(token)) throw new Error('token de anexos inválido')
    const rows = `${modal} .modal-body table tbody tr`
    try {
      // 1) sin filas viejas: una lectura tardía no puede devolver otra carpeta
      await page.evaluate((sel) => document.querySelectorAll(sel).forEach(tr => tr.remove()), rows)
      // 2) la función global del portal que abre el modal
      await page.evaluate((fn, t) => window[fn](t), openFn, token)
      // 3) esperar filas estables
      await waitForStableRows(rows, modal)
      return await outerHtml(`${modal} .modal-body`)
    } finally {
      await closeModal(modal)
    }
  }

  return {
    getHistorialHtml: () => outerHtml(SELECTORS.historial),
    getFijosHtml: async () => (await outerHtml(SELECTORS.fijos)) || outerHtml(SELECTORS.fijosFallback),
    getAnexosCausaHtml: (token) => readAnexoModal(SELECTORS.causa, token),
    getAnexosSolicitudHtml: (token) => readAnexoModal(SELECTORS.solicitud, token)
  }
}

module.exports = { createPageSource, SELECTORS }
