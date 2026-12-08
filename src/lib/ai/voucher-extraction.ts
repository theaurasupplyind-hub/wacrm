import { pdfToImages } from './pdf-to-images'

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'

const DEFAULT_MODEL = 'google/gemini-3.5-flash-lite'
const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_TOKENS = 8000

export interface VoucherData {
  monto: number | null
  fecha: string | null
  referencia: string | null
  banco: string | null
  nombre_cliente: string | null
  nombre_origen: string | null
  nombre_destino: string | null
  cbu_destino: string | null
  cuit_destino: string | null
}

interface OpenRouterContentPart {
  type: 'text' | 'image_url' | 'file'
  text?: string
  image_url?: { url: string; detail?: 'auto' | 'low' | 'high' }
  file?: { file_data: string; file_name?: string }
}

interface OpenRouterResponse {
  choices?: { message?: { content?: string } }[]
}

const IS_IMAGE = /^image\/(jpeg|png|gif|webp)/i

function resolveModel(): string {
  const env = process.env.VOUCHER_AI_MODEL
  return env && env.trim() ? env.trim() : DEFAULT_MODEL
}

function resolveApiKey(): string {
  const key = process.env.OPENROUTER_API_KEY
  if (!key) {
    throw new Error(
      'OPENROUTER_API_KEY is not set. Add it to your Vercel environment variables.',
    )
  }
  return key
}

/**
 * Call OpenRouter with a multimodal prompt (image or PDF).
 * Returns the raw text response — JSON extraction is handled
 * by `extractVoucherData`.
 */
async function callOpenRouterMultimodal(args: {
  systemPrompt: string
  base64: string
  mimeType: string
  model?: string
}): Promise<string> {
  const { systemPrompt, base64, mimeType, model } = args

  const parts: OpenRouterContentPart[] = [
    { type: 'text', text: systemPrompt },
  ]

  if (IS_IMAGE.test(mimeType)) {
    parts.push({
      type: 'image_url',
      image_url: {
        url: `data:${mimeType};base64,${base64}`,
        detail: 'high',
      },
    })
  } else if (mimeType === 'application/pdf') {
    const pages = await pdfToImages(base64)
    if (pages.length > 0) {
      for (const p of pages) {
        if (p.kind === 'text') {
          parts.push({
            type: 'text',
            text: `Contenido del comprobante:\n\n${p.content}`,
          })
        } else {
          parts.push({
            type: 'image_url',
            image_url: {
              url: `data:${p.mimeType};base64,${p.base64}`,
              detail: 'high',
            },
          })
        }
      }
    } else {
      parts.push({
        type: 'file',
        file: {
          file_data: base64,
          file_name: 'documento.pdf',
        },
      })
    }
  } else {
    parts.push({
      type: 'file',
      file: {
        file_data: base64,
        file_name: 'archivo',
      },
    })
  }

  const apiKey = resolveApiKey()
  const selectedModel = model || resolveModel()

  let res: Response
  try {
    res = await fetch(OPENROUTER_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: selectedModel,
        messages: [
          {
            role: 'user',
            content: parts,
          },
        ],
        max_tokens: DEFAULT_MAX_TOKENS,
        temperature: 0.1,
      }),
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      throw new Error('OpenRouter tardó demasiado en responder.')
    }
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`Error al contactar OpenRouter: ${msg}`)
  }

  if (!res.ok) {
    let detail = ''
    try {
      const body = (await res.json()) as { error?: { message?: string } }
      detail = body?.error?.message || ''
    } catch {
      // non-JSON error body
    }
    throw new Error(
      `OpenRouter respondió con error ${res.status}${detail ? `: ${detail}` : ''}`,
    )
  }

  const data = (await res.json().catch(() => null)) as OpenRouterResponse | null
  const text = data?.choices?.[0]?.message?.content
  if (!text || typeof text !== 'string' || !text.trim()) {
    throw new Error('OpenRouter devolvió una respuesta vacía.')
  }

  return text
}

/**
 * Extract a JSON block from a model response that might have
 * surrounding markdown or text.
 */
function extractJsonBlock(text: string): string {
  let cleaned = text.trim()

  const codeBlock = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (codeBlock?.[1]) {
    return codeBlock[1].trim()
  }

  // Unclosed opening fence — the response was truncated mid-block.
  const openFence = cleaned.match(/^```(?:json)?\s*([\s\S]*)$/)
  if (openFence?.[1]) {
    cleaned = openFence[1].trim()
  }

  const firstBrace = cleaned.indexOf('{')
  const lastBrace = cleaned.lastIndexOf('}')
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return cleaned.slice(firstBrace, lastBrace + 1)
  }
  if (firstBrace !== -1) {
    return cleaned.slice(firstBrace)
  }

  return cleaned
}

/**
 * Attempt to parse JSON that may have been truncated by the model
 * (e.g. cut off by the token limit). Tries progressively shorter slices
 * ending at a closing brace and closes any unclosed braces, so even a
 * partial object like `{"monto": 3` is recovered.
 */
function tryParseJson(raw: string): Record<string, unknown> | null {
  const closeBraces = (s: string) => {
    const opens = (s.match(/\{/g) || []).length
    const closes = (s.match(/\}/g) || []).length
    return opens > closes ? s + '}'.repeat(opens - closes) : s
  }

  const attempts = [raw]
  let idx = raw.length
  for (;;) {
    const lastClose = raw.lastIndexOf('}', idx - 1)
    if (lastClose === -1) break
    attempts.push(raw.slice(0, lastClose + 1))
    idx = lastClose
  }

  for (const attempt of attempts) {
    for (const candidate of [attempt, closeBraces(attempt)]) {
      try {
        const parsed = JSON.parse(candidate)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        // keep trying
      }
    }
  }

  return null
}

const FIELD_KEYS = [
  'monto',
  'fecha',
  'referencia',
  'banco',
  'nombre_cliente',
  'nombre_origen',
  'nombre_destino',
  'cbu_destino',
  'cuit_destino',
] as const

/**
 * Last-resort extraction: pull known fields out of a truncated response
 * via regex, so a cut-off JSON still yields a usable voucher.
 */
function extractFieldsFromText(raw: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of FIELD_KEYS) {
    const stringMatch = raw.match(new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`))
    if (stringMatch) {
      const value = stringMatch[1].trim()
      if (value) out[key] = value
      continue
    }
    const numberMatch = raw.match(
      new RegExp(`"${key}"\\s*:\\s*(-?[0-9]+(?:\\.[0-9]+)?)`),
    )
    if (numberMatch) {
      const num = parseFloat(numberMatch[1])
      if (Number.isFinite(num)) out[key] = num
    }
  }
  return out
}

/**
 * Parse the extracted JSON into a validated VoucherData object.
 */
function parseVoucherJson(raw: string): VoucherData {
  let parsed = tryParseJson(raw)

  if (!parsed) {
    const fallback = extractFieldsFromText(raw)
    if (Object.keys(fallback).length === 0) {
      throw new Error(
        'No se pudo interpretar la respuesta de la IA como JSON. Texto recibido: ' +
          raw.slice(0, 200),
      )
    }
    parsed = fallback
  }

  const monto = typeof parsed.monto === 'number' && Number.isFinite(parsed.monto)
    ? parsed.monto
    : typeof parsed.monto === 'string'
      ? parseFloat(parsed.monto)
      : null

  return {
    monto: monto && Number.isFinite(monto) ? monto : null,
    fecha: typeof parsed.fecha === 'string' && parsed.fecha.trim()
      ? parsed.fecha.trim()
      : null,
    referencia: typeof parsed.referencia === 'string' && parsed.referencia.trim()
      ? parsed.referencia.trim()
      : null,
    banco: typeof parsed.banco === 'string' && parsed.banco.trim()
      ? parsed.banco.trim()
      : null,
    nombre_cliente: typeof parsed.nombre_cliente === 'string' && parsed.nombre_cliente.trim()
      ? parsed.nombre_cliente.trim()
      : null,
    nombre_origen: typeof parsed.nombre_origen === 'string' && parsed.nombre_origen.trim()
      ? parsed.nombre_origen.trim()
      : null,
    nombre_destino: typeof parsed.nombre_destino === 'string' && parsed.nombre_destino.trim()
      ? parsed.nombre_destino.trim()
      : null,
    cbu_destino: typeof parsed.cbu_destino === 'string' && parsed.cbu_destino.trim()
      ? parsed.cbu_destino.trim().replace(/\s/g, '')
      : null,
    cuit_destino: typeof parsed.cuit_destino === 'string' && parsed.cuit_destino.trim()
      ? parsed.cuit_destino.trim().replace(/\s/g, '')
      : null,
  }
}

const VOUCHER_SYSTEM_PROMPT = `Analizá esta imagen o PDF de un comprobante de pago (transferencia bancaria, Mercado Pago, etc.).

Devolvé EXCLUSIVAMENTE un JSON sin texto adicional, con este formato:
{
  "monto": número (ej: 15000.50, sin signo de pesos),
  "fecha": string (ej: "15/03/2026", null si no se ve),
  "referencia": string (número de operación, comprobante o referencia, null si no se ve),
  "banco": string (nombre del banco o billetera, null si no se ve),
  "nombre_cliente": string (nombre del remitente o cliente que aparece en el comprobante, null si no se ve),
  "nombre_origen": string (nombre de QUIEN PAGÓ, el que aparece después de "DE" o como remitente, null si no se ve),
  "nombre_destino": string (nombre de QUIEN COBRÓ, el que aparece después de "PARA" o como beneficiario, null si no se ve),
  "cbu_destino": string (CBU, CVU o alias del que cobra si aparece en el comprobante, null si no se ve),
  "cuit_destino": string (CUIT/CUIL del que cobra si aparece en el comprobante, null si no se ve)
}

Reglas:
- Si un campo no se distingue claramente, poné null.
- No inventes datos si la imagen está borrosa o no se lee bien.
- El monto debe ser solo el número, sin símbolos ni texto.
- Distinguí correctamente entre origen (quien paga) y destino (quien cobra).
- El CBU/CVU son números largos (22 dígitos). CUIT tiene formato XX-XXXXXXXX-X.
- NUNCA devuelvas un nombre de archivo como nombre_cliente/nombre_origen/nombre_destino
  (ej: "Comprobante.pdf", "IMG_1234.jpg", "captura.png"). Solo nombres de personas o
  empresas que aparezcan como texto en el comprobante; si no hay, poné null.`

export async function extractVoucherData(args: {
  base64: string
  mimeType: string
  model?: string
}): Promise<VoucherData> {
  const text = await callOpenRouterMultimodal({
    systemPrompt: VOUCHER_SYSTEM_PROMPT,
    base64: args.base64,
    mimeType: args.mimeType,
    model: args.model,
  })

  const jsonBlock = extractJsonBlock(text)
  return parseVoucherJson(jsonBlock)
}
