'use strict'

/**
 * historial-parser.js  (Bloque A · componente 2)
 *
 * Convierte el HTML de la tabla "Historia" del modal de causa civil en
 * filas estructuradas. Es PURO: recibe un string y devuelve datos, sin
 * navegador ni red, por lo que se prueba con un fixture.
 *
 * Seguridad: el HTML viene de un sitio externo. Solo se aceptan
 *   - formularios cuyo action esté en ALLOWED_ACTION (mismo sitio, carpeta
 *     de documentos civiles) y cuyo token tenga forma de JWT;
 *   - anchors cuyo onclick sea EXACTAMENTE anexoSolicitudCivil('<token>').
 * Todo lo demás se descarta y se informa en `warnings`; nunca se ejecuta
 * ni se reenvía texto arbitrario del HTML.
 *
 * Los tokens JWT caducan (~1 h): no son identidad de nada. La identidad de
 * un documento es `key` = folio(+ocurrencia) + tipo + posición.
 */

const crypto = require('node:crypto')
const cheerio = require('cheerio')
const { parseTramiteDate } = require('./window-calculator')

const ALLOWED_ACTION = /^ADIR_871\/civil\/documentos\/[A-Za-z]+\.php$/
const FIELD_NAME = /^[A-Za-z]{1,32}$/
const TOKEN = /^[A-Za-z0-9._-]{10,4096}$/
const ANEXO_ONCLICK = /^anexoSolicitudCivil\('([A-Za-z0-9._-]{10,4096})'\);?$/

const COL = Object.freeze({
  FOLIO: 0, DOC: 1, ANEXO: 2, ETAPA: 3, TRAMITE: 4, DESC: 5, FECHA: 6, FOJA: 7, GEORREF: 8
})

const clean = (text) => (text || '').replace(/\s+/g, ' ').trim()

function kindFromAction (action) {
  return action.endsWith('/docCertificadoEscrito.php') ? 'certificado-escrito' : 'documento'
}

/**
 * @typedef {object} HistorialDoc
 * @property {string} key       identidad estable (no depende del token)
 * @property {'documento'|'certificado-escrito'} kind
 * @property {string} action    ruta relativa validada
 * @property {string} field     nombre del input oculto (dtaDoc, dtaCert…)
 * @property {string} token     JWT efímero
 * @property {string} title     title del anchor (informativo)
 *
 * @typedef {object} HistorialAnexo
 * @property {string} key
 * @property {'solicitud'} kind
 * @property {string} token     JWT efímero para anexoSolicitudCivil()
 *
 * @typedef {object} HistorialRow
 * @property {string} rowKey
 * @property {number} rowIndex
 * @property {string|null} folio
 * @property {string} etapa
 * @property {string} tramite
 * @property {string} descTramite
 * @property {boolean} isNulo        la fila viene marcada "[Nulo]"
 * @property {string} fecTramiteRaw
 * @property {import('luxon').DateTime|null} fecTramite
 * @property {number} foja
 * @property {boolean} hasGeorref
 * @property {HistorialDoc[]} docs
 * @property {HistorialAnexo[]} anexos
 */

/**
 * @param {string} html  HTML de la tabla (o de un fragmento que la contenga)
 * @returns {{rows: HistorialRow[], warnings: string[]}}
 */
function parseHistorial (html) {
  const warnings = []
  if (typeof html !== 'string' || html.length === 0) {
    return { rows: [], warnings: ['HTML de historial vacío'] }
  }

  const $ = cheerio.load(html)
  const folioCount = new Map()
  const rows = []

  $('tbody > tr').each((rowIndex, tr) => {
    const cells = $(tr).children('td')
    if (cells.length < 8) {
      warnings.push(`fila ${rowIndex}: ${cells.length} celdas, se esperaban >= 8; descartada`)
      return
    }
    const cell = (i) => cells.eq(i)

    const folio = clean(cell(COL.FOLIO).text()) || null
    const occurrence = folio ? (folioCount.get(folio) || 0) + 1 : 0
    if (folio) folioCount.set(folio, occurrence)
    const rowKey = folio
      ? (occurrence > 1 ? `${folio}#${occurrence}` : folio)
      : `idx${rowIndex}`

    // --- Documentos (columna Doc) ---
    const docs = []
    cell(COL.DOC).find('form').each((formIndex, form) => {
      const action = clean($(form).attr('action'))
      const input = $(form).find('input').first()
      const field = clean(input.attr('name'))
      const token = clean(input.attr('value'))

      if (!ALLOWED_ACTION.test(action) || !FIELD_NAME.test(field) || !TOKEN.test(token)) {
        warnings.push(`fila ${rowKey}: formulario ${formIndex} rechazado (action/campo/token inválido)`)
        return
      }
      const kind = kindFromAction(action)
      docs.push({
        key: `${rowKey}:${kind}:${docs.length}`,
        kind,
        action,
        field,
        token,
        title: clean($(form).find('a').first().attr('title'))
      })
    })

    // --- Anexos (columna Anexo) ---
    const anexos = []
    cell(COL.ANEXO).find('a[onclick]').each((_, a) => {
      const match = ANEXO_ONCLICK.exec(clean($(a).attr('onclick')))
      if (!match) {
        warnings.push(`fila ${rowKey}: onclick de anexo rechazado (no coincide con anexoSolicitudCivil('<token>'))`)
        return
      }
      anexos.push({ key: `${rowKey}:solicitud:${anexos.length}`, kind: 'solicitud', token: match[1] })
    })

    // --- Descripción: la plataforma antepone [Nulo] a trámites anulados ---
    const descRaw = clean(cell(COL.DESC).text())
    const isNulo = /^\[nulo\]/i.test(descRaw)
    const descTramite = descRaw.replace(/^\[nulo\]\s*/i, '')

    const fecTramiteRaw = clean(cell(COL.FECHA).text())
    const foja = parseInt(clean(cell(COL.FOJA).text()), 10)

    rows.push({
      rowKey,
      rowIndex,
      folio,
      etapa: clean(cell(COL.ETAPA).text()),
      tramite: clean(cell(COL.TRAMITE).text()),
      descTramite,
      isNulo,
      fecTramiteRaw,
      fecTramite: parseTramiteDate(fecTramiteRaw),
      foja: Number.isNaN(foja) ? 0 : foja,
      hasGeorref: cells.length > COL.GEORREF && cell(COL.GEORREF).find('a').length > 0,
      docs,
      anexos
    })
  })

  return { rows, warnings }
}

/**
 * Huella del historial: cambia si aparece/cambia/desaparece un trámite y
 * NO depende de los tokens (que son distintos en cada consulta).
 * Sirve para saber si el Ebook (todo el historial en un PDF) quedó viejo.
 *
 * @param {HistorialRow[]} rows
 * @returns {string} sha256 hex
 */
function computeHistoryFingerprint (rows) {
  const stable = rows.map(r => [
    r.rowKey, r.folio, r.fecTramiteRaw, r.etapa, r.tramite, r.descTramite,
    r.isNulo, r.foja, r.docs.length, r.anexos.length
  ])
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex')
}

module.exports = { parseHistorial, computeHistoryFingerprint, ALLOWED_ACTION, TOKEN, ANEXO_ONCLICK }
