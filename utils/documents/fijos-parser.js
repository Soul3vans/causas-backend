'use strict'

/**
 * fijos-parser.js  (Bloque A · componente 2b)
 *
 * Parsea el bloque superior del modal de causa:
 *   Texto Demanda · Anexos de la causa · Certificado de Envío · Ebook
 * Mismas reglas de seguridad que historial-parser: lista blanca de action,
 * nombre de campo esperado por documento y token con forma de JWT.
 */

const cheerio = require('cheerio')
const { ALLOWED_ACTION, TOKEN } = require('./historial-parser')
const { buildRelPath } = require('./document-manifest')

const ANEXO_CAUSA_ONCLICK = /^anexoCausaCivil\('([A-Za-z0-9._-]{10,4096})'\);?$/

// archivo del portal → nombre lógico + campo oculto esperado
const KNOWN = Object.freeze({
  'docu.php': { name: 'texto-demanda', field: 'valorEncTxtDmda' },
  'docCertificadoDemanda.php': { name: 'certificado-envio', field: 'dtaCert' },
  'newebookcivil.php': { name: 'ebook', field: 'dtaEbook' }
})

const clean = (text) => (text || '').replace(/\s+/g, ' ').trim()

/**
 * @param {string} html  HTML de la tabla `table-titulos`
 * @returns {{docs: Array<{name,action,field,token}>, anexosCausaToken: string|null, warnings: string[]}}
 */
function parseFijos (html) {
  const warnings = []
  const docs = []
  let anexosCausaToken = null
  if (typeof html !== 'string' || html.length === 0) {
    return { docs, anexosCausaToken, warnings: ['HTML de documentos fijos vacío'] }
  }

  const $ = cheerio.load(html)
  
  // Iterar solo los formularios que nos interesan, no todos los del modal.
  // KNOWN mapea: action (sin path) → { name, field }
  for (const [actionKey, known] of Object.entries(KNOWN)) {
    const form = $(`form[action*="${actionKey}"]`).first()
    if (!form.length) {
      // No es un error: la causa puede legítimamente no tener ese fijo.
      continue
    }
    const input = form.find(`input[name="${known.field}"]`)
    const token = clean(input.attr('value'))
    if (!TOKEN.test(token)) {
      warnings.push(`formulario ${known.name}: token inválido o ausente`)
      continue
    }
    docs.push({ name: known.name, action: clean(form.attr('action')), field: known.field, token })
  }

  // Extraer el token de "Anexos de la Causa" del onclick
  $('a[onclick]').each((_, a) => {
    const match = ANEXO_CAUSA_ONCLICK.exec(clean($(a).attr('onclick')))
    if (match) anexosCausaToken = match[1]
  })

  return { docs, anexosCausaToken, warnings }
}

/**
 * Convierte lo parseado en items listos para planSync/descarga.
 * Si se entrega `historyFingerprint`, el Ebook se marca para refrescarse
 * únicamente cuando cambie el historial (se sobrescribe de forma atómica).
 */
function toDownloadItems (docs, { historyFingerprint } = {}) {
  return docs.map(d => ({
    key: `fijo:${d.name}`,
    group: 'fijo',
    kind: d.name,
    fecha: null,
    relPath: buildRelPath({ group: 'fijo', name: d.name }),
    action: d.action,
    field: d.field,
    token: d.token,
    ...(d.name === 'ebook' && historyFingerprint ? { historyFingerprint } : {})
  }))
}

module.exports = { parseFijos, toDownloadItems, ANEXO_CAUSA_ONCLICK, KNOWN }
