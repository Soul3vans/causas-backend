'use strict'

/**
 * document-storage-local.js
 *
 * Almacenamiento en disco: <root>/<tribunalId>/<ROL>/<relPath>.
 * Misma interfaz que document-storage-gridfs.js, de modo que descargador,
 * poda y orquestador no saben dónde viven los archivos.
 *
 * Interfaz (todo async; `identity` = { tribunalId, rol }):
 *   kind, prepareCase(identity), loadManifest(identity), saveManifest(identity, manifest),
 *   stat(identity, relPath) → { bytes } | null
 *   openWriter(identity, relPath) → { write(chunk), commit(), abort() }   (publicación atómica)
 *   remove(identity, relPath) → boolean
 *   openReader(identity, relPath) → Readable
 */

const fs = require('node:fs/promises')
const fsSync = require('node:fs')
const path = require('node:path')
const { createPathGuard } = require('./safe-paths')
const { loadManifest, saveManifest } = require('./document-manifest')

function createLocalStorage ({ root } = {}) {
  const guard = createPathGuard(root)
  const caseDir = (identity) => guard.caseDir(identity.tribunalId, identity.rol)

  async function resolve (identity, relPath) {
    const dir = caseDir(identity)
    await guard.assertNoSymlink(dir)
    const target = guard.resolveInCase(dir, relPath)
    await guard.assertNoSymlink(target)
    return { dir, target }
  }

  return {
    kind: 'local',
    root: guard.root,

    async prepareCase (identity) {
      const dir = caseDir(identity)
      await guard.assertNoSymlink(dir)
      return dir
    },

    loadManifest: (identity) => loadManifest(path.join(caseDir(identity), 'manifest.json'), identity),
    saveManifest: (identity, manifest) => saveManifest(path.join(caseDir(identity), 'manifest.json'), manifest),

    async stat (identity, relPath) {
      const { target } = await resolve(identity, relPath)
      try {
        const stat = await fs.stat(target)
        return stat.isFile() ? { bytes: stat.size } : null
      } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
      }
    },

    async openWriter (identity, relPath) {
      const { target } = await resolve(identity, relPath)
      await fs.mkdir(path.dirname(target), { recursive: true })
      const part = `${target}.part`
      await fs.rm(part, { force: true }) // resto de una ejecución interrumpida
      const handle = await fs.open(part, 'wx')
      return {
        write: (chunk) => handle.write(chunk),
        async commit () {
          await handle.close()
          await fs.rename(part, target)
        },
        async abort () {
          await handle.close().catch(() => {})
          await fs.rm(part, { force: true }).catch(() => {})
        }
      }
    },

    async remove (identity, relPath) {
      const { dir, target } = await resolve(identity, relPath)
      try {
        await fs.lstat(target)
      } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
      }
      await fs.rm(target, { force: true })
      // carpeta de folio vacía → se quita; historial/ y la carpeta de la causa se conservan
      const parent = path.dirname(target)
      if (path.relative(dir, parent) !== 'historial') await fs.rmdir(parent).catch(() => {})
      return true
    },

    async openReader (identity, relPath) {
      const { target } = await resolve(identity, relPath)
      return fsSync.createReadStream(target)
    }
  }
}

module.exports = { createLocalStorage }
