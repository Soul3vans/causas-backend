'use strict'

const mongoose = require('mongoose')

/**
 * Reserva exclusiva por causa.
 *
 * _id = caseId garantiza una única reserva por causa.
 * processId identifica al proceso propietario de la reserva.
 *
 * No utiliza TTL: una reserva no debe expirar mientras el scraper
 * continúa trabajando.
 */
const ActiveCaseJobSchema = new mongoose.Schema(
  {
    _id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Cases',
      required: true
    },
    processId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ProcessStatus',
      required: true
    },
    createdAt: {
      type: Date,
      default: Date.now,
      required: true
    }
  },
  {
    versionKey: false,
    collection: 'activecasejobs'
  }
)

/**
 * Adquiere una reserva.
 *
 * Si otra operación ya reservó el mismo caseId, MongoDB rechaza
 * la inserción por duplicidad de _id.
 *
 * Devuelve:
 *   true  -> reserva adquirida
 *   false -> causa reservada por otro proceso
 */
async function acquire (caseId, processId) {
  try {
    await this.create({
      _id: caseId,
      processId
    })
    return true
  } catch (error) {
    if (error.code === 11000) return false
    throw error
  }
}

/**
 * Libera exclusivamente la reserva perteneciente al processId indicado.
 * Una operación antigua nunca puede liberar la reserva de otro proceso.
 */
async function release (caseId, processId) {
  const result = await this.deleteOne({
    _id: caseId,
    processId
  })

  return result.deletedCount === 1
}

ActiveCaseJobSchema.statics.acquire = acquire
ActiveCaseJobSchema.statics.release = release

module.exports = mongoose.model('ActiveCaseJobs', ActiveCaseJobSchema)
