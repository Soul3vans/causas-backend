'use strict'

/**
 * Doble en memoria de GridFSBucket y de una colección de Mongo, SOLO para tests.
 * Imita lo esencial del driver: el archivo solo existe (en `files`) cuando la
 * subida termina completa; abort() descarta; find().toArray(); delete(id).
 */
const { Readable } = require('node:stream')

class FakeBucket {
  constructor () {
    this.files = []
    this.seq = 0
    this.uploads = 0
  }

  openUploadStream (filename, { metadata } = {}) {
    const bucket = this
    const id = `file${++this.seq}`
    const chunks = []
    const listeners = {}
    this.uploads++
    return {
      id,
      write (chunk, cb) { chunks.push(Buffer.from(chunk)); if (cb) setImmediate(cb); return true },
      end () {
        setImmediate(() => {
          const data = Buffer.concat(chunks)
          bucket.files.push({ _id: id, filename, length: data.length, uploadDate: new Date(Date.now() + bucket.seq), metadata, data })
          for (const fn of listeners.finish || []) fn()
        })
      },
      once (event, fn) { (listeners[event] ||= []).push(fn) },
      async abort () { chunks.length = 0 }
    }
  }

  find (query) {
    const found = this.files.filter(f => f.filename === query.filename)
    return { toArray: async () => found.map(({ data, ...meta }) => meta) }
  }

  async delete (id) {
    const index = this.files.findIndex(f => f._id === id)
    if (index === -1) throw new Error('FileNotFound')
    this.files.splice(index, 1)
  }

  openDownloadStream (id) {
    const file = this.files.find(f => f._id === id)
    return Readable.from([file.data])
  }
}

class FakeCollection {
  constructor () { this.docs = new Map() }
  async findOne ({ _id }) { return this.docs.has(_id) ? structuredClone(this.docs.get(_id)) : null }
  async replaceOne ({ _id }, doc) { this.docs.set(_id, structuredClone(doc)) }
  async insertOne (doc) { this.docs.set(doc._id, structuredClone(doc)) }
  async deleteOne ({ _id }) { this.docs.delete(_id) }
}

module.exports = { FakeBucket, FakeCollection }
