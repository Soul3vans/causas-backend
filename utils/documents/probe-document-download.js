#!/usr/bin/env node
'use strict'

/**
 * probe-document-download.js
 *
 * PRUEBA de diagnóstico (no escribe archivos): ¿el portal entrega el PDF
 * con un GET que lleva SOLO el token de la URL, sin cookies de sesión?
 *
 * Uso (desde la raíz del proyecto, con el token aún vigente: dura ~1 hora):
 *   node scripts/probe-document-download.js "<URL completa con token>"
 *
 * Prueba opcional CON cookies, para comparar si la primera falla:
 *   PROBE_COOKIE='nombre=valor; otra=valor' node scripts/probe-document-download.js "<URL>"
 *
 * Cómo obtener las URLs: ver el fragmento de consola que acompaña a este script.
 *
 * Seguridad: solo https, solo oficinajudicialvirtual.pjud.cl y solo
 * /ADIR_871/civil/documentos/. El token nunca se imprime.
 */

const DEFAULTS = {
  allowedProtocols: ['https:'],
  allowedHosts: ['oficinajudicialvirtual.pjud.cl'],
  pathPrefix: '/ADIR_871/civil/documentos/',
  maxBytes: 200 * 1024 * 1024, // mismo tope que el descargador
  timeoutMs: 5 * 60 * 1000
}

function describeUrl (url) {
  const names = [...url.searchParams.keys()].join(',')
  return `${url.origin}${url.pathname}?${names}=<token omitido>`
}

async function attempt (url, { cookie, maxBytes, timeoutMs }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  const result = { cookie: Boolean(cookie), status: null, redirectTo: null, contentType: null, contentLength: null, disposition: null, bytes: 0, isPdf: false, startsWith: '', ms: 0, error: null }

  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: cookie ? { cookie } : {}
    })
    result.status = response.status
    result.contentType = response.headers.get('content-type')
    result.contentLength = response.headers.get('content-length')
    result.disposition = response.headers.get('content-disposition')
    const location = response.headers.get('location')
    if (location) {
      const target = new URL(location, url)
      result.redirectTo = `${target.origin}${target.pathname}`
    }

    if (response.status === 200 && response.body) {
      let head = Buffer.alloc(0)
      let firstBytes = Buffer.alloc(0)
      for await (const chunk of response.body) {
        result.bytes += chunk.length
        if (head.length < 5) head = Buffer.concat([head, chunk]).subarray(0, 5)
        if (firstBytes.length < 60) firstBytes = Buffer.concat([firstBytes, chunk]).subarray(0, 60)
        if (result.bytes > maxBytes) { result.error = `supera ${maxBytes} bytes; lectura cortada`; break }
      }
      result.isPdf = head.subarray(0, 5).toString('latin1') === '%PDF-'
      result.startsWith = firstBytes.toString('latin1').replace(/[^\x20-\x7e]/g, '.')
    }
  } catch (error) {
    result.error = controller.signal.aborted ? `timeout ${timeoutMs}ms` : (error.cause?.code || error.name)
  } finally {
    clearTimeout(timer)
    result.ms = Date.now() - started
  }
  return result
}

/** @returns {Promise<{ok: boolean, results: object[]}>} */
async function probe (rawUrl, options = {}) {
  const opts = { ...DEFAULTS, ...options }
  let url
  try { url = new URL(rawUrl) } catch { throw new Error('URL inválida') }
  if (!opts.allowedProtocols.includes(url.protocol) || !opts.allowedHosts.includes(url.hostname) || !url.pathname.startsWith(opts.pathPrefix)) {
    throw new Error('URL fuera de lo permitido (https, oficinajudicialvirtual.pjud.cl, /ADIR_871/civil/documentos/)')
  }

  const results = [await attempt(url, { ...opts, cookie: null })]
  const withoutCookies = results[0]
  if (!(withoutCookies.status === 200 && withoutCookies.isPdf) && opts.cookie) {
    results.push(await attempt(url, { ...opts, cookie: opts.cookie }))
  }
  return { ok: withoutCookies.status === 200 && withoutCookies.isPdf, url: describeUrl(url), results }
}

function print ({ ok, url, results }) {
  console.log(`\nURL: ${url}`)
  for (const r of results) {
    console.log(`\n--- ${r.cookie ? 'CON cookies' : 'SIN cookies (solo token en la URL)'} ---`)
    console.log(`status:          ${r.status ?? '(sin respuesta)'}`)
    if (r.redirectTo) console.log(`redirige a:      ${r.redirectTo}`)
    console.log(`content-type:    ${r.contentType}`)
    console.log(`content-length:  ${r.contentLength}`)
    if (r.disposition) console.log(`disposition:     ${r.disposition}`)
    console.log(`bytes leídos:    ${r.bytes} (${(r.bytes / 1024 / 1024).toFixed(2)} MB)`)
    console.log(`empieza con %PDF-: ${r.isPdf ? 'SÍ' : 'NO'}`)
    console.log(`inicio del cuerpo: "${r.startsWith}"`)
    console.log(`tiempo:          ${r.ms} ms`)
    if (r.error) console.log(`error:           ${r.error}`)
  }
  console.log(`\nRESULTADO: ${ok
    ? 'OK. El portal entrega el PDF solo con el token: descarga HTTP directa viable.'
    : 'FALLA sin cookies. Si "CON cookies" funcionó, habrá que descargar desde el contexto de la página.'}\n`)
}

if (require.main === module) {
  const [url] = process.argv.slice(2)
  if (!url) {
    console.error('Uso: node scripts/probe-document-download.js "<URL con token>"')
    process.exit(2)
  }
  probe(url, { cookie: process.env.PROBE_COOKIE || null })
    .then((outcome) => { print(outcome); process.exit(outcome.ok ? 0 : 1) })
    .catch((error) => { console.error(`Error: ${error.message}`); process.exit(2) })
}

module.exports = { probe, describeUrl }
