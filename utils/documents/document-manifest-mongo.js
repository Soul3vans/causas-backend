'use strict'

const {
  createManifest,
  validateManifest
} = require('./document-manifest')

const { parseTribunalId, parseRol } = require('./safe-paths')

const COLLECTION_NAME = 'documentmanifests'

function createMongoManifestStorage ({ collection, logger = console } = {}) {
  if (!collection) {
    throw new Error('createMongoManifestStorage requiere una colección MongoDB')
  }

  function idOf (identity) {
    return `${parseTribunalId(identity.tribunalId)}/${parseRol(identity.rol)}`
  }

  return {
    kind: 'mongodb',

    async loadManifest (identity) {
      const _id = idOf(identity)
      const doc = await collection.findOne({ _id })

      if (!doc) {
        return {
          manifest: createManifest(identity),
          recovered: false
        }
      }

      try {
        return {
          manifest: validateManifest(doc.manifest, identity),
          recovered: false
        }
      } catch (error) {
        logger.error?.(
          `❌ Manifiesto Atlas inválido para ${_id}: ${error.message}`
        )

        throw new Error(
          `Manifiesto Atlas inválido para ${_id}; registro conservado: ${error.message}`
        )
      }
    },

    async saveManifest (identity, manifest) {
      const _id = idOf(identity)

      validateManifest(manifest, identity)

      await collection.replaceOne(
        { _id },
        { _id, manifest },
        { upsert: true }
      )
    }
  }
}

module.exports = {
  COLLECTION_NAME,
  createMongoManifestStorage
}
