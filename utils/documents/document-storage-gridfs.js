'use strict'

/**
 * document-storage-gridfs.js
 *
 * Guarda los documentos en MongoDB (GridFS) con la MISMA estructura de
 * carpetas: el `filename` de cada archivo es
 *     <tribunalId>/<ROL>/<relPath>      p. ej. 273/C-21503-2024/fijos/ebook.pdf
 * y el manifest vive en una colección aparte (un documento por causa).
 *
 * No depende del driver: recibe un `bucket` (mongodb.GridFSBucket) y la
 * colección de manifests ya creados. Ver el armado en scrapper.js:
 *
 *   const db = mongoose.connection.db
 *   createGridFsStorage({
 *     bucket: new mongoose.mongo.GridFSBucket(db, { bucketName: 'documents' }),
 *     manifests: db.collection('documentmanifests')
 *   })
 *
 * Publicación atómica: GridFS solo registra el archivo (documento en
 * `documents.files`) cuando la subida termina completa; una subida cortada
 * se aborta y no es visible. Al reemplazar un archivo, la versión anterior
 * se borra DESPUÉS de que la nueva quedó completa.
 *
 * ⚠️ Cuota: Atlas M0 ofrece 512 MB en total (incluye el resto de la BD).
 */

const { parseTribunalId, parseRol, isSafeRelPath, PathSecurityError } = require('./safe-paths')
const { createManifest, validateManifest } = require('./document-manifest')

function createGridFsStorage ({ bucket, manifests, logger = console } = {}) {
  if (!bucket || !manifests) throw new Error('createGridFsStorage requiere bucket y manifests')

  const idOf = (identity) => `${parseTribunalId(identity.tribunalId)}/${parseRol(identity.rol)}`
  const keyOf = (identity, relPath) => {
    if (!isSafeRelPath(relPath)) throw new PathSecurityError('ruta relativa inválida')
    return `${idOf(identity)}/${relPath}`
  }

  /** Todas las versiones de un archivo, la más nueva primero. */
  async function versions (filename) {
    const files = await bucket.find({ filename }).toArray()
    return files.sort((a, b) => new Date(b.uploadDate) - new Date(a.uploadDate))
  }

  return {
    kind: 'gridfs',

    async prepareCase (identity) {
      return idOf(identity)
    },

    async loadManifest (identity) {
      const _id = idOf(identity)
      const doc = await manifests.findOne({ _id })
      if (!doc) return { manifest: createManifest(identity), recovered: false }
      try {
        return { manifest: validateManifest(doc.manifest, identity), recovered: false }
      } catch (error) {
        // se conserva el dañado para inspección y se parte de cero (nunca se poda con datos dudosos)
        await manifests.insertOne({ _id: `${_id}#corrupt-${Date.now()}`, manifest: doc.manifest, reason: error.message })
        await manifests.deleteOne({ _id })
        return { manifest: createManifest(identity), recovered: true, reason: error.message }
      }
    },

    async saveManifest (identity, manifest) {
      await manifests.replaceOne({ _id: idOf(identity) }, { _id: idOf(identity), manifest }, { upsert: true })
    },

    async stat (identity, relPath) {
      const [latest] = await versions(keyOf(identity, relPath))
      return latest ? { bytes: latest.length } : null
    },

    async openWriter (identity, relPath) {
      const filename = keyOf(identity, relPath)
      const stream = bucket.openUploadStream(filename, {
        metadata: { tribunalId: String(identity.tribunalId), rol: identity.rol, relPath }
      })
      return {
        write: (chunk) => new Promise((resolve, reject) => {
          stream.write(chunk, (error) => (error ? reject(error) : resolve()))
        }),
        async commit () {
          await new Promise((resolve, reject) => {
            stream.once('finish', resolve)
            stream.once('error', reject)
            stream.end()
          })
          // la nueva ya está completa: recién ahora se eliminan las anteriores
          for (const file of await versions(filename)) {
            if (String(file._id) !== String(stream.id)) await bucket.delete(file._id)
          }
        },
        async abort () {
          try { await stream.abort() } catch (error) { logger.warn?.(`⚠️ gridfs abort: ${error.message}`) }
        }
      }
    },

    async remove (identity, relPath) {
      const files = await versions(keyOf(identity, relPath))
      for (const file of files) await bucket.delete(file._id)
      return files.length > 0
    },

    async openReader (identity, relPath) {
      const [latest] = await versions(keyOf(identity, relPath))
      if (!latest) throw new Error('archivo no encontrado')
      return bucket.openDownloadStream(latest._id)
    }
  }
}

module.exports = { createGridFsStorage }
