'use strict'

/**
 * safe-paths.js  (Bloque A · componente 3)
 *
 * Único lugar donde se construyen rutas de disco para documentos.
 * Todo lo que llega del portal (ROL, tribunal, nombres, referencias) es
 * texto no confiable: aquí se valida o se normaliza ANTES de tocar el FS.
 *
 * Estructura acordada:  <root>/<tribunalId>/<ROL>/<fijos|historial>/...
 *
 * Garantías:
 *  - tribunalId solo dígitos; ROL con forma LIBRO-NUMERO-AÑO.
 *  - ninguna ruta resuelta puede salir de <root> (../, absolutas, NUL, \).
 *  - assertNoSymlink() impide escribir/borrar a través de enlaces simbólicos.
 */

const path = require('node:path')
const fs = require('node:fs/promises')

// utils/documents → ../../documents = <raíz del proyecto>/documents
// (misma ubicación que usa hoy FileSystemService)
const DEFAULT_ROOT = path.resolve(__dirname, '../../documents')

const TRIBUNAL_ID = /^\d{1,6}$/
const ROL = /^[A-Za-z0-9]{1,6}-\d{1,8}-\d{4}$/
// Ruta relativa dentro de la carpeta de una causa: hasta 5 segmentos,
// cada uno empieza con alfanumérico (por eso no admite "." ni "..").
const SEGMENT = '[A-Za-z0-9][A-Za-z0-9._-]{0,99}'
const REL_PATH = new RegExp(`^${SEGMENT}(?:/${SEGMENT}){0,4}$`)

class PathSecurityError extends Error {
  constructor (message) {
    super(message)
    this.name = 'PathSecurityError'
  }
}

function parseTribunalId (value) {
  const text = String(value ?? '').trim()
  if (!TRIBUNAL_ID.test(text)) throw new PathSecurityError('tribunalId inválido')
  return text
}

function parseRol (value) {
  const text = String(value ?? '').trim()
  if (!ROL.test(text)) throw new PathSecurityError('ROL inválido')
  return text
}

function isSafeRelPath (value) {
  return typeof value === 'string' && REL_PATH.test(value) && !value.includes('..')
}

/** true si target está estrictamente DENTRO de base (no es base misma). */
function isInside (base, target) {
  const rel = path.relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

/**
 * Convierte texto del portal en un nombre de archivo seguro y legible:
 * sin tildes, minúsculas, solo [a-z0-9-], longitud acotada.
 */
function safeFileName (text, { maxLength = 80, fallback = 'archivo' } = {}) {
  const base = String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '')
  return base || fallback
}

function createPathGuard (root = DEFAULT_ROOT) {
  const absRoot = path.resolve(root)

  /** <root>/<tribunalId>/<ROL> */
  function caseDir (tribunalId, rol) {
    const dir = path.join(absRoot, parseTribunalId(tribunalId), parseRol(rol))
    if (!isInside(absRoot, dir)) throw new PathSecurityError('ruta fuera del directorio de documentos')
    return dir
  }

  /** Resuelve una ruta relativa (ya validada) dentro de la carpeta de la causa. */
  function resolveInCase (dir, relPath) {
    if (!isSafeRelPath(relPath)) throw new PathSecurityError('ruta relativa inválida')
    const target = path.join(dir, ...relPath.split('/'))
    if (!isInside(dir, target) || !isInside(absRoot, target)) {
      throw new PathSecurityError('ruta fuera de la carpeta de la causa')
    }
    return target
  }

  /**
   * Falla si algún componente EXISTENTE entre root y target es un enlace
   * simbólico. Los componentes que aún no existen se ignoran.
   */
  async function assertNoSymlink (target) {
    if (!isInside(absRoot, target)) throw new PathSecurityError('ruta fuera del directorio de documentos')
    let current = absRoot
    for (const segment of path.relative(absRoot, target).split(path.sep)) {
      current = path.join(current, segment)
      try {
        const stat = await fs.lstat(current)
        if (stat.isSymbolicLink()) throw new PathSecurityError('enlace simbólico no permitido')
      } catch (error) {
        if (error.code === 'ENOENT') return
        throw error
      }
    }
  }

  return { root: absRoot, caseDir, resolveInCase, assertNoSymlink }
}

module.exports = {
  DEFAULT_ROOT,
  PathSecurityError,
  createPathGuard,
  parseTribunalId,
  parseRol,
  isSafeRelPath,
  isInside,
  safeFileName
}
