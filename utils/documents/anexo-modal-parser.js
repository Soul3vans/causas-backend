'use strict'

/**
 * anexo-modal-parser.js  (Bloque A · componente 2c)
 *
 * Parsea el contenido de un modal de anexos (Doc. · Fecha · Referencia).
 * Validado contra #modalAnexoSolicitudCivil. El modal de "Anexos de la
 * causa" se asume con la misma estructura: pendiente de confirmar con su HTML.
 */

const cheerio = require('cheerio')
const { ALLOWED_ACTION, TOKEN } = require('./historial-parser')
const { parseTramiteDate } = require('./window-calculator')
const { buildRelPath } = require('./document-manifest')

const FIELD_NAME = /^[A-Za-z]{1,32}$/
const clean = (text) => (text || '').replace(/\s+/g, ' ').trim()

/**
 * @param {string} html  innerHTML/outerHTML del modal
 * @returns {{items: Array<{index,fecha,reference,action,field,token}>, warnings: string[]}}
 */
function parseAnexoModal (html) {
  const warnings = []
  const items = []
  if (typeof html !== 'string' || html.length === 0) {
    return { items, warnings: ['HTML de modal de anexos vacío'] }
  }

  const $ = cheerio.load(html)
  $('.modal-body table tbody tr').each((rowIndex, tr) => {
    const cells = $(tr).children('td')
    const form = $(tr).find('form').first()
    const action = clean(form.attr('action'))
    const input = form.find('input').first()
    const field = clean(input.attr('name'))
    const token = clean(input.attr('value'))

    if (cells.length < 3 || !ALLOWED_ACTION.test(action) || !FIELD_NAME.test(field) || !TOKEN.test(token)) {
      warnings.push(`anexo ${rowIndex}: fila rechazada (estructura/action/token inválido)`)
      return
    }
    const fecha = parseTramiteDate(clean(cells.eq(1).text()))
    items.push({
      index: items.length,
      fecha: fecha ? fecha.toISODate() : null,
      reference: clean(cells.eq(2).text()),
      action,
      field,
      token
    })
  })
  return { items, warnings }
}

/**
 * Items de descarga para los anexos de una fila de Historial.
 * La ventana se decide por la fecha de la FILA (Fec. Trámite), no la del anexo.
 */
function toSolicitudItems ({ rowKey, rowFecha, items }) {
  return items.map(it => ({
    key: `${rowKey}:anexo:${it.index}`,
    group: 'historial',
    kind: 'anexo',
    fecha: rowFecha,
    relPath: buildRelPath({ group: 'historial', rowKey, kind: 'anexo', index: it.index, fecha: rowFecha, reference: it.reference }),
    action: it.action,
    field: it.field,
    token: it.token
  }))
}

/** Items de descarga para "Anexos de la causa" (siempre completos, grupo fijo). */
function toCausaItems (items) {
  return items.map(it => ({
    key: `fijo:anexo-causa:${it.index}`,
    group: 'fijo',
    kind: 'anexo-causa',
    fecha: null,
    relPath: buildRelPath({
      group: 'fijo',
      subdir: 'anexos-causa',
      name: `${String(it.index + 1).padStart(2, '0')}-${it.reference || 'anexo'}`
    }),
    action: it.action,
    field: it.field,
    token: it.token
  }))
}

module.exports = { parseAnexoModal, toSolicitudItems, toCausaItems }
