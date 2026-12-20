#!/usr/bin/env node
// ============================================================================
// Gateway local de DESENVOLVIMENTO (same-site) do Comentou.
//
// Escuta em http://localhost:<GATEWAY_PORT> (exemplo padrão: 3000) e encaminha:
//   • /api*  → API em http://localhost:<PORT> (default 2222) — webhooks e OAuth;
//   • demais → Vite em http://localhost:5173 (front), incluindo WebSocket/HMR.
//
// É um gateway OPCIONAL de desenvolvimento; NÃO altera a porta da API (2222).
// É o alvo do túnel: `npx cloudflared tunnel --url http://localhost:<GATEWAY_PORT>`.
// Assim front + API ficam no MESMO origin HTTPS (trycloudflare) em dev, o que
// mantém o cookie HttpOnly/SameSite=Lax do OAuth funcionando sem enfraquecer
// a política de cookies de produção.
//
// Sem dependências externas (node:http + node:net). Não faz cache e não loga
// tokens, cookies nem corpos.
// ============================================================================

import http from 'node:http'
import net from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_GATEWAY_PORT = 3000
export const DEFAULT_API_TARGET = 'http://localhost:2222'
export const DEFAULT_FRONT_TARGET = 'http://localhost:5173'

/** Roteamento puro: `/api...` → API; qualquer outro path → front (Vite). */
export function classifyGatewayTarget(pathname) {
  const path = typeof pathname === 'string' ? pathname : '/'
  return path.startsWith('/api') ? 'api' : 'front'
}

/** Configurável por GATEWAY_PORT / API_TARGET / FRONT_TARGET (defaults de exemplo). */
export function gatewayConfig(env = process.env) {
  const rawPort = Number(env['GATEWAY_PORT'])
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : DEFAULT_GATEWAY_PORT
  return {
    port,
    apiTarget: env['API_TARGET'] || DEFAULT_API_TARGET,
    frontTarget: env['FRONT_TARGET'] || DEFAULT_FRONT_TARGET,
  }
}

/**
 * Monta os headers do upstream: preserva todos os headers recebidos (cookie,
 * authorization, content-type, etc.), ajusta `host` ao destino e propaga
 * x-forwarded-* para o Express (`trust proxy`) e para o Vite (`allowedHosts`).
 */
export function buildUpstreamHeaders(reqHeaders, targetUrl, remoteAddress) {
  const target = targetUrl instanceof URL ? targetUrl : new URL(targetUrl)
  const headers = { ...reqHeaders }
  const originalHost = reqHeaders['host']
  headers['host'] = target.host
  if (originalHost) {
    headers['x-forwarded-host'] = reqHeaders['x-forwarded-host'] || originalHost
  }
  headers['x-forwarded-proto'] = reqHeaders['x-forwarded-proto'] || 'http'
  const forwardedFor = reqHeaders['x-forwarded-for']
  if (remoteAddress) {
    headers['x-forwarded-for'] = forwardedFor ? `${forwardedFor}, ${remoteAddress}` : remoteAddress
  }
  return headers
}

function targetFor(pathname, config) {
  const kind = classifyGatewayTarget(pathname)
  return {
    kind,
    base: kind === 'api' ? config.apiTarget : config.frontTarget,
  }
}

export function createGatewayServer(config = gatewayConfig()) {
  const server = http.createServer((req, res) => {
    let targetBase = config.frontTarget
    try {
      const { base } = targetFor(req.url || '/', config)
      targetBase = base
      const target = new URL(targetBase)
      const headers = buildUpstreamHeaders(req.headers, target, req.socket.remoteAddress)
      const upstream = http.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          method: req.method,
          path: req.url || '/',
          headers,
        },
        (upstreamRes) => {
          // Preserva status e TODOS os headers do upstream (inclui set-cookie,
          // location e content-type). O corpo segue como stream (corpo cru).
          res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
          upstreamRes.pipe(res)
        },
      )

      upstream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(
            JSON.stringify({
              success: false,
              message: 'Gateway de desenvolvimento: o serviço local de destino não respondeu.',
            }),
          )
        } else {
          res.destroy()
        }
      })

      req.on('aborted', () => upstream.destroy())
      req.pipe(upstream)
    } catch {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ success: false, message: 'Gateway de desenvolvimento: destino inválido.' }))
    }
  })

  // WebSocket/HMR do Vite (e qualquer upgrade): túnel TCP cru para o destino.
  server.on('upgrade', (req, clientSocket, head) => {
    let target
    try {
      target = new URL(targetFor(req.url || '/', config).base)
    } catch {
      clientSocket.destroy()
      return
    }

    const upstream = net.connect(
      Number(target.port || (target.protocol === 'https:' ? 443 : 80)),
      target.hostname,
      () => {
        const headers = buildUpstreamHeaders(req.headers, target, req.socket.remoteAddress)
        const lines = []
        for (const [key, value] of Object.entries(headers)) {
          if (value === undefined) continue
          if (Array.isArray(value)) {
            for (const item of value) lines.push(`${key}: ${item}\r\n`)
          } else {
            lines.push(`${key}: ${value}\r\n`)
          }
        }
        upstream.write(`${req.method} ${req.url} HTTP/${req.httpVersion}\r\n${lines.join('')}\r\n`)
        if (head && head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      },
    )

    const closeBoth = () => {
      upstream.destroy()
      clientSocket.destroy()
    }
    upstream.on('error', () => {
      try {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      } catch {
        // socket já fechado
      }
      closeBoth()
    })
    clientSocket.on('error', closeBoth)
  })

  return server
}

function isMainModule() {
  if (!process.argv[1]) return false
  return import.meta.url === pathToFileURL(resolve(process.argv[1])).href
}

if (isMainModule()) {
  const config = gatewayConfig()
  const server = createGatewayServer(config)
  server.listen(config.port, () => {
    console.log(`[gateway] Dev gateway same-site em http://localhost:${config.port}`)
    console.log(`[gateway]   /api* → ${config.apiTarget}`)
    console.log(`[gateway]   demais → ${config.frontTarget}`)
  })
  server.on('error', (error) => {
    console.error('[gateway] falha ao iniciar:', error.message)
    process.exit(1)
  })
  const shutdown = () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 2_000).unref()
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
