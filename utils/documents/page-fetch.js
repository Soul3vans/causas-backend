'use strict'

/**
 * page-fetch.js  (transporte alternativo del descargador)
 *
 * Un `fetchImpl` compatible con document-downloader que hace la petición
 * DENTRO de la pestaña de Chromium (mismo origen, mismas cookies, mismo
 * transporte TLS/HTTP que el navegador) y devuelve el cuerpo en streaming
 * hacia Node, con contrapresión:
 *
 *   Node ── page.evaluate(startInPage) ──▶ fetch() en la página
 *   Node ◀── exposeFunction(bridge): chunks base64 ── lector del cuerpo
 *
 * El bridge espera la respuesta de Node antes de leer el siguiente trozo, así
 * que un destino lento (GridFS) frena la lectura y la memoria no crece.
 *
 * Seguridad: la URL la valida el descargador (buildDocumentUrl) antes de
 * llegar aquí; además, si el navegador termina en otro origen se aborta.
 * Es solo para URLs del mismo origen del portal: la página activa debe estar
 * en oficinajudicialvirtual.pjud.cl.
 */

const BRIDGE = '__docFetchBridge'
const MAX_QUEUED_CHUNKS = 4

/** Corre DENTRO de la página: debe ser autocontenida (sin cierres). */
async function startInPage ({ id, url, bridge }) {
  const registry = (window.__docFetchCtl = window.__docFetchCtl || {})
  const ctl = new AbortController()
  registry[id] = ctl

  let resp
  try {
    resp = await fetch(url, { method: 'GET', credentials: 'include', redirect: 'follow', cache: 'no-store', signal: ctl.signal })
  } catch (e) {
    delete registry[id]
    return { error: String((e && e.message) || e) }
  }
  if (new URL(resp.url).origin !== window.location.origin) {
    ctl.abort()
    delete registry[id]
    return { error: 'redirección a otro origen' }
  }

  const headers = {}
  for (const name of ['content-type', 'content-length', 'content-disposition', 'location']) {
    const value = resp.headers.get(name)
    if (value !== null) headers[name] = value
  }
  if (!resp.body) {
    await window[bridge](id, 'end')
    delete registry[id]
    return { status: resp.status, headers }
  }

  ;(async () => {
    try {
      const reader = resp.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        let bin = ''
        for (let i = 0; i < value.length; i += 0x8000) bin += String.fromCharCode.apply(null, value.subarray(i, i + 0x8000))
        const keepGoing = await window[bridge](id, 'chunk', btoa(bin))
        if (keepGoing === false) { ctl.abort(); break }
      }
      await window[bridge](id, 'end')
    } catch (e) {
      await window[bridge](id, 'error', String((e && e.message) || e)).catch(() => {})
    } finally {
      delete registry[id]
    }
  })()

  return { status: resp.status, headers }
}

const bridges = new WeakMap() // page → Promise<{ streams, seq }>

function ensureBridge (page) {
  if (!bridges.has(page)) {
    const state = { streams: new Map(), seq: 0 }
    const ready = page.exposeFunction(BRIDGE, (id, type, payload) => onEvent(state, id, type, payload)).then(() => state)
    bridges.set(page, ready)
    ready.catch(() => bridges.delete(page))
  }
  return bridges.get(page)
}

function wake (stream) {
  if (stream.waiter) { const w = stream.waiter; stream.waiter = null; w() }
}

function onEvent (state, id, type, payload) {
  const stream = state.streams.get(id)
  if (!stream || stream.closed) return false // el consumidor ya no quiere más
  if (type === 'chunk') {
    stream.queue.push(Buffer.from(payload, 'base64'))
    wake(stream)
    if (stream.queue.length >= MAX_QUEUED_CHUNKS) {
      return new Promise((resolve) => { stream.drain = () => resolve(true) }) // contrapresión
    }
    return true
  }
  if (type === 'end') stream.ended = true
  if (type === 'error') stream.error = new Error(payload)
  wake(stream)
  return true
}

/**
 * @param {{evaluate: Function, exposeFunction: Function}} page
 * @returns {(url: string, init?: {signal?: AbortSignal}) => Promise<{status: number, headers: {get: Function}, body: AsyncIterable<Buffer>}>}
 */
function createPageFetch (page) {
  return async function pageFetch (url, init = {}) {
    const state = await ensureBridge(page)
    const id = ++state.seq
    const stream = { queue: [], ended: false, error: null, waiter: null, drain: null, closed: false }
    state.streams.set(id, stream)

    const cancelInPage = () => page.evaluate((key) => {
      const ctl = window.__docFetchCtl && window.__docFetchCtl[key]
      if (ctl) ctl.abort()
    }, id).catch(() => {})
    const close = () => { stream.closed = true; state.streams.delete(id); if (stream.drain) stream.drain() }
    const onAbort = () => { stream.error = stream.error || new Error('aborted'); wake(stream); cancelInPage() }

    if (init.signal) {
      if (init.signal.aborted) onAbort()
      else init.signal.addEventListener('abort', onAbort, { once: true })
    }

    let head
    try {
      head = await page.evaluate(startInPage, { id, url: String(url), bridge: BRIDGE })
    } catch (error) {
      close()
      throw error
    }
    if (head.error || (init.signal && init.signal.aborted)) {
      close()
      throw new Error(head.error || 'aborted')
    }

    //console.log('[PAGE-FETCH]', url, '→ status:', head.status, 'content-type:', head.headers['content-type'], 'location:', head.headers['location'] || '-')

    async function * body () {
      try {
        for (;;) {
          if (stream.queue.length) {
            const chunk = stream.queue.shift()
            if (stream.drain && stream.queue.length < MAX_QUEUED_CHUNKS) { const d = stream.drain; stream.drain = null; d() }
            yield chunk
            continue
          }
          if (stream.error) throw stream.error
          if (stream.ended) return
          await new Promise((resolve) => { stream.waiter = resolve })
        }
      } finally {
        if (!stream.ended && !stream.error) cancelInPage()
        close()
      }
    }

    return {
      status: head.status,
      headers: { get: (name) => head.headers[String(name).toLowerCase()] ?? null },
      body: body()
    }
  }
}

module.exports = { createPageFetch, BRIDGE }
