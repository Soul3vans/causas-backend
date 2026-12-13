'use strict'

/**
 * storage-factory.js
 *
 * Elige dónde se guardan los documentos según DOCUMENT_STORAGE:
 *   local  (por defecto) → disco, raíz DOCUMENTS_DIR (efímero en Render)
 *   gridfs               → MongoDB GridFS sobre la conexión mongoose YA abierta
 *
 * Fail-safe: si se pidió gridfs y no se puede armar (conexión aún cerrada,
 * driver ausente), NO se cae a disco en silencio —en Render se perdería
 * todo en el siguiente deploy—: se lanza un error y document-sync queda
 * desactivado en esa ejecución (getDocumentSyncOption ya lo captura).
 */

const { createLocalStorage } = require('./document-storage-local')
const { createGridFsStorage } = require('./document-storage-gridfs')

const BUCKET_NAME = 'documents'
const MANIFESTS_COLLECTION = 'documentmanifests'

/**
 * @param {{ env?: object, mongoose?: object, logger?: object }} [deps]
 * @returns {object} storage con la interfaz de document-storage-*.js
 */
function buildDocumentStorage ({ env = process.env, mongoose, logger = console } = {}) {
  const kind = String(env.DOCUMENT_STORAGE || 'local').toLowerCase()

  if (kind === 'local') {
    return createLocalStorage({ root: env.DOCUMENTS_DIR || undefined })
  }
  if (kind !== 'gridfs') {
    throw new Error(`DOCUMENT_STORAGE inválido: "${kind}" (use local o gridfs)`)
  }

  const m = mongoose || require('mongoose')
  const db = m.connection && m.connection.readyState === 1 ? m.connection.db : null
  if (!db) throw new Error('DOCUMENT_STORAGE=gridfs pero la conexión a MongoDB no está lista')

  return createGridFsStorage({
    bucket: new m.mongo.GridFSBucket(db, { bucketName: BUCKET_NAME }),
    manifests: db.collection(MANIFESTS_COLLECTION),
    logger
  })
}

module.exports = { buildDocumentStorage, BUCKET_NAME, MANIFESTS_COLLECTION }
