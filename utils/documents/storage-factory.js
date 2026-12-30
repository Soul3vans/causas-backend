'use strict'

/**
 * DOCUMENT_STORAGE:
 *   local  → PDF en disco y manifiestos en MongoDB Atlas.
 *   gridfs → PDF en GridFS y manifiestos en MongoDB Atlas.
 *
 * No existe fallback silencioso a manifiestos locales.
 */

const { createLocalStorage } = require('./document-storage-local')
const { createGridFsStorage } = require('./document-storage-gridfs')
const { createMongoManifestStorage } = require('./document-manifest-mongo')

const BUCKET_NAME = 'documents'
const MANIFESTS_COLLECTION = 'documentmanifests'

function getMongoDb (mongoose) {
  const m = mongoose || require('mongoose')
  const db = m.connection && m.connection.readyState === 1
    ? m.connection.db
    : null

  if (!db) {
    throw new Error('Almacenamiento de documentos requiere conexión MongoDB activa')
  }

  return { m, db }
}

function buildDocumentStorage ({ env = process.env, mongoose, logger = console } = {}) {
  const kind = String(env.DOCUMENT_STORAGE || 'local').toLowerCase()

  if (kind !== 'local' && kind !== 'gridfs') {
    throw new Error(`DOCUMENT_STORAGE inválido: "${kind}" (use local o gridfs)`)
  }

  const { m, db } = getMongoDb(mongoose)

  const manifestStorage = createMongoManifestStorage({
    collection: db.collection(MANIFESTS_COLLECTION),
    logger
  })

  if (kind === 'local') {
    const localStorage = createLocalStorage({
      root: env.DOCUMENTS_DIR || undefined
    })

    return {
      ...localStorage,
      kind: 'local',
      loadManifest: manifestStorage.loadManifest,
      saveManifest: manifestStorage.saveManifest
    }
  }

  return createGridFsStorage({
    bucket: new m.mongo.GridFSBucket(db, { bucketName: BUCKET_NAME }),
    manifests: db.collection(MANIFESTS_COLLECTION),
    logger
  })
}

module.exports = {
  buildDocumentStorage,
  BUCKET_NAME,
  MANIFESTS_COLLECTION
}
