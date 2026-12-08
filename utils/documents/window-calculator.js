'use strict'

/**
 * window-calculator.js  (Bloque A · componente 1)
 *
 * Funciones PURAS (sin I/O) para calcular la ventana de fechas que decide
 * qué documentos de Historial se conservan.
 *
 * Regla acordada:
 *   fin    = mayor Fec. Trámite del historial de ESA causa
 *   inicio = fin - 2 meses (clamp de fin de mes, ej. 30/04 → 28/02)
 *   ambos extremos inclusivos
 */

const { DateTime } = require('luxon')

const ZONE = 'America/Santiago'
const DEFAULT_WINDOW_MONTHS = 2

// Primer dd/mm/yyyy dentro del texto. Tolera "13/05/2025 (13/05/2025)".
const DATE_TOKEN = /(\d{1,2})\/(\d{1,2})\/(\d{4})/

/**
 * @param {string|null|undefined} raw  texto de la celda Fec. Trámite
 * @returns {DateTime|null} día (00:00 hora de Chile) o null si no es válida
 */
function parseTramiteDate (raw) {
  if (typeof raw !== 'string') return null
  const match = DATE_TOKEN.exec(raw)
  if (!match) return null

  const [, day, month, year] = match.map(Number)
  const date = DateTime.fromObject({ year, month, day }, { zone: ZONE })
  return date.isValid ? date.startOf('day') : null
}

/**
 * Calcula la ventana a partir de una lista de fechas (DateTime o null).
 *
 * Guardia anti-typo: se ignoran fechas posteriores a "mañana" (según `now`).
 * Una fecha basura en el futuro movería la ventana y la poda borraría
 * documentos legítimos. Un trámite no puede tener fecha futura.
 *
 * @param {Array<DateTime|null>} dates
 * @param {object} [options]
 * @param {number} [options.months=2]
 * @param {DateTime} [options.now]  inyectable para tests
 * @returns {{start: DateTime, end: DateTime}|null} null si no hay fechas válidas
 */
function computeWindow (dates, { months = DEFAULT_WINDOW_MONTHS, now = DateTime.now().setZone(ZONE) } = {}) {
  const limit = now.setZone(ZONE).startOf('day').plus({ days: 1 })

  const valid = (dates || []).filter(d => d && d.isValid && d <= limit)
  if (valid.length === 0) return null

  const end = valid.reduce((max, d) => (d > max ? d : max)).startOf('day')
  const start = end.minus({ months }).startOf('day')
  return { start, end }
}

/**
 * @param {DateTime|null} date
 * @param {{start: DateTime, end: DateTime}|null} window
 * @returns {boolean} true si date ∈ [start, end]; false si no hay fecha o ventana
 */
function isWithinWindow (date, window) {
  if (!date || !date.isValid || !window) return false
  const day = date.startOf('day')
  return day >= window.start && day <= window.end
}

module.exports = {
  ZONE,
  DEFAULT_WINDOW_MONTHS,
  parseTramiteDate,
  computeWindow,
  isWithinWindow
}
