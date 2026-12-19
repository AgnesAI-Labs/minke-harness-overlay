// Ported from source/src/web-search/provider.ts.
//
// The upstream provider is a credential-free RSS search provider: it sends no
// cookies, authorization headers, referrers or ambient browser state, rejects
// non-RSS responses, caps response size and redirects, and normalizes each
// parsed item into a portable source record. Only the upstream host error base
// class is replaced by the local `WebSearchError`; every wire value (endpoint,
// `format=rss`, `setlang`, content-type checks, redirect policy, byte budgets)
// is kept unchanged.

export const WEB_SEARCH_PROVIDER_ID = 'minke-public-search'
export const WEB_SEARCH_DEFAULT_BASE_URL = 'https://www.bing.com/search'
export const WEB_SEARCH_DEFAULT_TIMEOUT_MS = 15000
export const WEB_SEARCH_DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024
export const WEB_SEARCH_DEFAULT_USER_AGENT = 'Minke/0.11.0 (+https://github.com/lencx/Minke)'

const MAX_QUERY_CHARS = 2048
const MAX_REQUEST_URL_BYTES = 8192
const MAX_REDIRECTS = 3
const MAX_PARSED_SOURCES = 50
const MAX_TITLE_CHARS = 512
const MAX_SNIPPET_CHARS = 2048
const MAX_TIMER_MS = 2147483647
const RSS_CONTENT_TYPE = /^(?:application\/(?:rss\+xml|xml)|text\/xml)(?:\s*;|$)/iu
const UNSAFE_XML_DECLARATION = /<!\s*(?:DOCTYPE|ENTITY)\b/iu
const UNSAFE_TEXT_CONTROLS =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])

export class WebSearchError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.name = 'WebSearchError'
    this.code = code
  }
}

export class WebSearchProvider {
  constructor(options) {
    this.id = WEB_SEARCH_PROVIDER_ID
    this.options = options
  }

  available() {
    return (
      searchEndpoint(this.options.baseURL) !== undefined &&
      positiveInteger(this.options.timeoutMs) &&
      positiveInteger(this.options.maxResponseBytes) &&
      String(this.options.userAgent ?? '').trim().length > 0
    )
  }

  async search(request, signal) {
    if (aborted(signal)) throw new WebSearchError('web search aborted', 'WEB_ABORTED')
    const query = String(request.query ?? '').trim()
    if (query.length === 0 || query.length > MAX_QUERY_CHARS) {
      throw new WebSearchError(
        `web search query must contain 1–${String(MAX_QUERY_CHARS)} characters`,
        'WEB_SEARCH_INVALID_QUERY',
      )
    }
    const endpoint = searchEndpoint(this.options.baseURL)
    if (endpoint === undefined) {
      throw new WebSearchError(
        'web search endpoint is invalid',
        'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
      )
    }
    endpoint.searchParams.set('q', query)
    endpoint.searchParams.set('format', 'rss')
    if (isBingHost(endpoint.hostname)) {
      endpoint.searchParams.set('setlang', 'en-us')
    }
    if (new TextEncoder().encode(endpoint.toString()).byteLength > MAX_REQUEST_URL_BYTES) {
      throw new WebSearchError(
        `web search request URL exceeds ${String(MAX_REQUEST_URL_BYTES)} bytes`,
        'WEB_SEARCH_INVALID_QUERY',
      )
    }

    const timeout = new AbortController()
    const timer = setTimeout(
      () => timeout.abort(new Error('web search timed out')),
      this.options.timeoutMs,
    )
    timer.unref?.()
    const requestSignal =
      signal === undefined ? timeout.signal : AbortSignal.any([signal, timeout.signal])

    try {
      const response = await this.request(endpoint, requestSignal)
      return parseRssSearchResult(
        await readResponseText(response, this.options.maxResponseBytes, requestSignal),
      )
    } catch (error) {
      if (aborted(signal)) {
        throw new WebSearchError('web search aborted', 'WEB_ABORTED', { cause: error })
      }
      if (timeout.signal.aborted) {
        throw new WebSearchError('web search timed out', 'WEB_SEARCH_TIMEOUT', { cause: error })
      }
      if (error instanceof WebSearchError) throw error
      throw new WebSearchError(`web search request failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', {
        cause: error,
      })
    } finally {
      clearTimeout(timer)
    }
  }

  async request(initialURL, signal) {
    let currentURL = initialURL
    for (let redirects = 0; ; redirects += 1) {
      let response
      try {
        response = await fetch(currentURL, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            accept: 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8',
            'user-agent': this.options.userAgent,
          },
          signal,
        })
      } catch (error) {
        throw new WebSearchError(`web search transport failed: ${String(error)}`, 'WEB_PROVIDER_ERROR', {
          cause: error,
        })
      }

      if (!REDIRECT_STATUS.has(response.status)) {
        if (!response.ok) {
          await response.body?.cancel()
          throw new WebSearchError(
            `web search endpoint returned HTTP ${String(response.status)}`,
            'WEB_PROVIDER_ERROR',
          )
        }
        const contentType = response.headers.get('content-type')
        if (contentType === null || !RSS_CONTENT_TYPE.test(contentType)) {
          await response.body?.cancel()
          throw new WebSearchError(
            `web search endpoint returned unsupported content type "${contentType ?? 'unknown'}"`,
            'WEB_SEARCH_UNSUPPORTED_RESPONSE',
          )
        }
        return response
      }

      if (redirects >= MAX_REDIRECTS) {
        await response.body?.cancel()
        throw new WebSearchError(
          `web search exceeded ${String(MAX_REDIRECTS)} redirects`,
          'WEB_SEARCH_REDIRECT_BLOCKED',
        )
      }
      const location = response.headers.get('location')
      if (location === null) {
        await response.body?.cancel()
        throw new WebSearchError('web search redirect omitted its Location header', 'WEB_SEARCH_REDIRECT_BLOCKED')
      }
      let target
      try {
        target = new URL(location, currentURL)
      } catch (error) {
        await response.body?.cancel()
        throw new WebSearchError('web search redirect contained an invalid URL', 'WEB_SEARCH_REDIRECT_BLOCKED', {
          cause: error,
        })
      }
      if (!allowedRedirect(currentURL, target)) {
        await response.body?.cancel()
        throw new WebSearchError(`web search refused redirect to ${target.origin}`, 'WEB_SEARCH_REDIRECT_BLOCKED')
      }
      await response.body?.cancel()
      currentURL = target
    }
  }
}

export function describeEndpoint(value) {
  const endpoint = searchEndpoint(value)
  if (endpoint === undefined) {
    return {
      ok: false,
      reason:
        'endpoint must be an absolute https URL (http only for loopback hosts) without credentials or fragment',
    }
  }
  return {
    ok: true,
    origin: endpoint.origin,
    pathname: endpoint.pathname,
    mode: isBingHost(endpoint.hostname) ? 'bing-rss' : 'custom-rss',
    queryParams: ['q', 'format=rss'],
  }
}

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0 && value <= MAX_TIMER_MS
}

function aborted(signal) {
  return signal?.aborted === true
}

function searchEndpoint(value) {
  let parsed
  try {
    parsed = new URL(String(value))
  } catch {
    return undefined
  }
  if (
    (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== ''
  ) {
    return undefined
  }
  return parsed
}

export function isBingHost(hostname) {
  const normalized = hostname.toLowerCase()
  return normalized === 'bing.com' || normalized.endsWith('.bing.com')
}

function isLoopbackHost(hostname) {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/gu, '')
  return (
    normalized === 'localhost' ||
    normalized === '::1' ||
    /^127(?:\.\d{1,3}){3}$/u.test(normalized)
  )
}

// Custom endpoints may only redirect within their own origin. Bing's public RSS
// endpoint additionally performs HTTPS country-host redirects such as
// `www.bing.com` → `cn.bing.com`; keep those on Bing and on `/search`.
function allowedRedirect(from, target) {
  if (target.username !== '' || target.password !== '' || target.hash !== '') return false
  if (from.origin === target.origin) {
    return target.protocol === 'https:' || target.protocol === 'http:'
  }
  return (
    from.protocol === 'https:' &&
    target.protocol === 'https:' &&
    isBingHost(from.hostname) &&
    isBingHost(target.hostname) &&
    target.pathname === '/search'
  )
}

async function readResponseText(response, maxBytes, signal) {
  const declared = response.headers.get('content-length')
  if (declared !== null && Number.isFinite(Number(declared)) && Number(declared) > maxBytes) {
    await response.body?.cancel()
    throw new WebSearchError(`web search response exceeds ${String(maxBytes)} bytes`, 'WEB_SEARCH_RESPONSE_TOO_LARGE')
  }
  if (response.body === null) return ''

  const chunks = []
  let total = 0
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (total + value.byteLength > maxBytes) {
        throw new WebSearchError(
          `web search response exceeds ${String(maxBytes)} bytes`,
          'WEB_SEARCH_RESPONSE_TOO_LARGE',
        )
      }
      chunks.push(value)
      total += value.byteLength
    }
  } catch (error) {
    if (signal.aborted) throw error
    if (error instanceof WebSearchError) throw error
    throw new WebSearchError(`web search response could not be read: ${String(error)}`, 'WEB_PROVIDER_ERROR', {
      cause: error,
    })
  } finally {
    await reader.cancel().catch(() => {})
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new WebSearchError('web search response is not valid UTF-8', 'WEB_SEARCH_INVALID_RESPONSE', {
      cause: error,
    })
  }
}

export function parseRssSearchResult(xml) {
  if (UNSAFE_XML_DECLARATION.test(xml)) {
    throw new WebSearchError(
      'web search RSS contains a forbidden XML declaration',
      'WEB_SEARCH_INVALID_RESPONSE',
    )
  }
  if (
    !/<rss(?:\s[^>]*)?>/iu.test(xml) ||
    !/<channel(?:\s[^>]*)?>/iu.test(xml) ||
    !/<\/channel\s*>/iu.test(xml) ||
    !/<\/rss\s*>/iu.test(xml)
  ) {
    throw new WebSearchError('web search response is not an RSS channel', 'WEB_SEARCH_INVALID_RESPONSE')
  }
  const sources = []
  const seen = new Set()
  const items = xml.match(/<item(?:\s[^>]*)?>[\s\S]*?<\/item\s*>/giu) ?? []
  for (const item of items) {
    const url = portableHttpURL(xmlTag(item, 'link'))
    if (url === undefined || seen.has(url)) continue
    seen.add(url)
    const title = boundedText(normalizedText(xmlTag(item, 'title')), MAX_TITLE_CHARS)
    const snippet = boundedText(normalizedSnippet(xmlTag(item, 'description')), MAX_SNIPPET_CHARS)
    const publishedAt = normalizedDate(xmlTag(item, 'pubDate'))
    sources.push({
      url,
      ...(title === undefined ? {} : { title }),
      ...(snippet === undefined ? {} : { snippet }),
      ...(publishedAt === undefined ? {} : { publishedAt }),
    })
    if (sources.length === MAX_PARSED_SOURCES) break
  }
  return {
    sources,
    truncated: items.length > sources.length && sources.length === MAX_PARSED_SOURCES,
  }
}

function xmlTag(item, tag) {
  const expression = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}\\s*>`, 'iu')
  return expression.exec(item)?.[1]
}

function unwrapCdata(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/giu, '$1')
}

function decodeXmlEntities(value) {
  const named = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: '\u00a0', quot: '"' }
  return value.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/giu,
    (entity, decimal, hexadecimal, name) => {
      const numeric =
        decimal !== undefined && decimal !== ''
          ? Number.parseInt(decimal, 10)
          : hexadecimal !== undefined && hexadecimal !== ''
            ? Number.parseInt(hexadecimal, 16)
            : undefined
      if (numeric !== undefined && Number.isInteger(numeric) && numeric >= 0 && numeric <= 0x10ffff) {
        return String.fromCodePoint(numeric)
      }
      return named[name?.toLowerCase()] ?? entity
    },
  )
}

function normalizedText(value) {
  if (value === undefined) return undefined
  const text = decodeXmlEntities(unwrapCdata(value))
    .replace(UNSAFE_TEXT_CONTROLS, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return text === '' ? undefined : text
}

function normalizedSnippet(value) {
  const decoded = normalizedText(value)
  if (decoded === undefined) return undefined
  const text = decodeXmlEntities(decoded.replace(/<[^>]*>/gu, ' '))
    .replace(UNSAFE_TEXT_CONTROLS, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return text === '' ? undefined : text
}

function boundedText(value, maxChars) {
  return value === undefined ? undefined : value.slice(0, maxChars)
}

function portableHttpURL(value) {
  const text = normalizedText(value)
  if (text === undefined) return undefined
  try {
    const url = new URL(text)
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') {
      return undefined
    }
    url.hash = ''
    return url.toString()
  } catch {
    return undefined
  }
}

function normalizedDate(value) {
  const text = normalizedText(value)
  if (text === undefined) return undefined
  const milliseconds = Date.parse(text)
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : undefined
}
