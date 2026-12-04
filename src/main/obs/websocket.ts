import crypto from 'node:crypto'
import net, { type Server, type Socket } from 'node:net'
import type { EngineState, ObsWebSocketSettings, ObsWebSocketStatus } from '@shared/types'
import type { Translate, TranslationKey } from '@shared/i18n'
import { EN } from '@shared/i18n'
import { OBS_PORT_MAX, OBS_PORT_MIN } from '@shared/defaults'

/**
 * A minimal obs-websocket v5 compatible control endpoint.
 *
 * Scope: remote-control clients (Streamer.bot, Touch Portal, Deckboard, custom
 * scripts) should be able to point at this app instead of OBS and drive the
 * stream. Only the stream control requests do real work —
 *
 *   SetStreamServiceSettings, StartStream, StopStream
 *
 * — plus the handful of read requests a client asks during connect
 * (GetVersion / GetStreamStatus / GetSceneList / …). Every other request is
 * answered with a generic success, which is what the task asks for: a client
 * that wants to know "is the output running" must not be told the feature is
 * missing.
 *
 * Implemented on `node:net` + `node:crypto` on purpose: the server has to live
 * in the electron-vite main bundle, so pulling in `ws` would mean touching the
 * build config for one feature. The wire protocol needed here (RFC 6455 text
 * frames, no extensions, no fragmentation of outgoing messages) is small.
 */

/* ------------------------------------------------------------------ *
 * Protocol constants
 * ------------------------------------------------------------------ */

/** obs-websocket 5.x reports its own version in the version object. */
export const OBS_WS_VERSION = '5.5.2'
export const OBS_WS_RPC_VERSION = 1
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const SUBPROTOCOL = 'obswebsocket.json'
/** Requests larger than this are refused outright (protects against garbage). */
const MAX_FRAME_BYTES = 16 * 1024 * 1024
/** How long a socket may sit in the HTTP upgrade phase before it is dropped. */
const HANDSHAKE_TIMEOUT_MS = 5000

/** obs-websocket opcodes. */
const OP_HELLO = 0
const OP_IDENTIFY = 1
const OP_IDENTIFIED = 2
const OP_REIDENTIFY = 3
const OP_REQUEST = 6
const OP_REQUEST_RESPONSE = 7

/** obs-websocket `RequestStatus` codes. */
const REQUEST_STATUS = { success: 100, notSupported: 204, invalidData: 400, notIdentified: 403 } as const

export interface ObsWebSocketDeps {
  settings: () => ObsWebSocketSettings
  /** RTMP destination currently configured (address + stream key). */
  streamTarget: () => { server: string; streamKey: string }
  /** Writes address/key back into the session settings. */
  applyStreamTarget: (patch: { server?: string; streamKey?: string }) => void
  engineState: () => EngineState
  startStream: () => Promise<unknown>
  stopStream: () => Promise<unknown>
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void
  /**
   * Message lookup for the log lines this server produces.
   *
   * Injected rather than imported: this module is also bundled on its own for the
   * obs-websocket protocol test, which runs without the application's settings
   * store — an import of it would pull Electron into that bundle and fail at load.
   * Defaults to the reference language so a caller that does not care still works.
   */
  t?: Translate<TranslationKey>
}

/* ------------------------------------------------------------------ *
 * Wire helpers
 * ------------------------------------------------------------------ */

/** Encodes one unmasked server -> client frame (text unless `opcode` says otherwise). */
function encodeFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, payload])
}

interface DecodedFrame {
  fin: boolean
  opcode: number
  payload: Buffer
}

interface DecodeResult {
  frame: DecodedFrame | null
  rest: Buffer
}

/**
 * Decodes the next complete frame.
 *
 * Client frames are always masked; an unmasked one is a protocol error, so the
 * connection is torn down instead of guessing. Fragmented frames are handled by
 * the caller (opcode 0 continuations simply append to its buffer).
 */
function decodeFrame(buf: Buffer): DecodeResult | null {
  if (buf.length < 2) return { frame: null, rest: buf }
  const b0 = buf[0]
  const b1 = buf[1]
  const fin = (b0 & 0x80) !== 0
  const opcode = b0 & 0x0f
  const masked = (b1 & 0x80) !== 0
  let len = b1 & 0x7f
  let offset = 2
  if (len === 126) {
    if (buf.length < offset + 2) return { frame: null, rest: buf }
    len = buf.readUInt16BE(offset)
    offset += 2
  } else if (len === 127) {
    if (buf.length < offset + 8) return { frame: null, rest: buf }
    const big = buf.readBigUInt64BE(offset)
    if (big > BigInt(MAX_FRAME_BYTES)) return null
    len = Number(big)
    offset += 8
  }
  if (len > MAX_FRAME_BYTES) return null
  if (!masked) return null
  if (buf.length < offset + 4 + len) return { frame: null, rest: buf }
  const mask = buf.subarray(offset, offset + 4)
  offset += 4
  const payload = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i += 1) payload[i] = buf[offset + i] ^ mask[i & 3]
  return { frame: { fin, opcode, payload }, rest: buf.subarray(offset + len) }
}

export function obsAuthString(password: string, salt: string, challenge: string): string {
  const secret = crypto.createHash('sha256').update(`${password}${salt}`, 'utf8').digest('base64')
  return crypto.createHash('sha256').update(`${secret}${challenge}`, 'utf8').digest('base64')
}

/* ------------------------------------------------------------------ *
 * Connected client
 * ------------------------------------------------------------------ */

interface Client {
  id: number
  socket: Socket
  buffer: Buffer
  /** Accumulates a fragmented message until its final frame arrives. */
  fragment: Buffer | null
  fragmentOpcode: number
  upgraded: boolean
  identified: boolean
  /** Assigned by Identify; only echoed in event payloads. */
  sessionId: string
  remote: string
  handshakeTimer: NodeJS.Timeout | null
}

/* ------------------------------------------------------------------ *
 * Server
 * ------------------------------------------------------------------ */

export class ObsWebSocketServer {
  private readonly deps: ObsWebSocketDeps
  /** Log text lookup; the reference language when the caller supplies none. */
  private readonly t: Translate<TranslationKey>
  private server: Server | null = null
  private clients = new Set<Client>()
  private nextId = 1
  private lastError = ''
  private boundHost = ''
  private boundPort = 0
  /** Identity of the listener currently expected to own the port. */
  private runningKey = ''
  /**
   * Monotonic identity for listener callbacks.
   *
   * `listen` and its error handler are asynchronous; a callback from a listener
   * that `apply()` or `stop()` has already replaced must not write back into the
   * new one's state.
   */
  private generation = 0

  constructor(deps: ObsWebSocketDeps) {
    this.deps = deps
    this.t = deps.t ?? ((key) => EN[key])
  }

  /* ---------------------------------------------------------- *
   * Lifecycle
   * ---------------------------------------------------------- */

  status(): ObsWebSocketStatus {
    const configured = this.deps.settings()
    const host = this.server ? this.boundHost : configured.host || '127.0.0.1'
    const port = this.server ? this.boundPort : Number(configured.port) || 0
    // `0.0.0.0` is a bind address, not something a client can connect to; show the
    // loopback equivalent instead of a URL that fails for every client.
    const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
    return {
      running: this.server !== null,
      host,
      port,
      url: `ws://${connectHost.includes(':') ? `[${connectHost}]` : connectHost}:${port}`,
      clients: this.identifiedCount(),
      error: this.lastError
    }
  }

  /** Applies the current settings; safe to call on every settings change. */
  apply(): ObsWebSocketStatus {
    const cfg = this.deps.settings()
    if (!cfg.enabled) {
      const wasRunning = this.server !== null
      this.stop()
      this.lastError = ''
      if (wasRunning) this.deps.log('info', this.t('main.engine.obsStopped'))
      return this.status()
    }

    const host = (cfg.host || '127.0.0.1').trim()
    const port = normalizePort(cfg.port)
    // The password is part of the identity: changing it must drop existing
    // connections, which were authorised against the old one.
    const key = `${host}|${port}|${cfg.password}`
    if (this.server && this.runningKey === key) return this.status()

    this.stop()
    this.start(host, port, key)
    return this.status()
  }

  private start(host: string, port: number, key: string): void {
    this.lastError = ''
    this.generation += 1
    const generation = this.generation
    const server = net.createServer((socket) => this.onConnection(socket))
    /*
     * Publish the listener synchronously. It used to be assigned only in the
     * `listen` callback, while `apply()`'s de-duplication read `this.server` — two
     * applies inside that window each started a listener, and the older one kept
     * the port open with no handle left to close it.
     */
    this.server = server
    this.runningKey = key
    this.boundHost = host
    this.boundPort = port
    server.on('error', (err: NodeJS.ErrnoException) => {
      if (generation !== this.generation) return
      this.lastError =
        err.code === 'EADDRINUSE'
          ? this.t('main.engine.obsPortInUse', { port })
          : err.message
      this.deps.log('error', this.t('main.engine.obsStartFailed', { host, port, error: this.lastError }))
      if (this.server === server) {
        this.server = null
        this.runningKey = ''
      }
      try {
        server.close()
      } catch {
        /* already dead */
      }
    })
    server.listen({ host, port, exclusive: true }, () => {
      if (generation !== this.generation) {
        // A newer apply()/stop() superseded this listener while DNS/bind resolved.
        try {
          server.close()
        } catch {
          /* ignore */
        }
        return
      }
      this.lastError = ''
      this.deps.log(
        'info',
        this.t('main.engine.obsStarted', {
          url: this.status().url,
          auth: this.t(this.deps.settings().password ? 'main.engine.obsNeedsPassword' : 'main.engine.obsNoPassword')
        })
      )
      const password = this.deps.settings().password
      if (!password && !isLoopback(host)) {
        this.deps.log('warn', this.t('main.engine.obsExposedNoPassword', { host }))
      }
    })
  }

  stop(): void {
    this.generation += 1
    const server = this.server
    this.server = null
    this.runningKey = ''
    for (const c of [...this.clients]) this.dropClient(c)
    if (server) {
      try {
        server.close()
      } catch {
        /* ignore */
      }
    }
  }

  private identifiedCount(): number {
    let n = 0
    for (const c of this.clients) if (c.identified) n += 1
    return n
  }

  /* ---------------------------------------------------------- *
   * Connection / HTTP upgrade
   * ---------------------------------------------------------- */

  private onConnection(socket: Socket): void {
    const client: Client = {
      id: this.nextId++,
      socket,
      buffer: Buffer.alloc(0),
      fragment: null,
      fragmentOpcode: 0,
      upgraded: false,
      identified: false,
      sessionId: '',
      remote: `${socket.remoteAddress ?? '?'}:${socket.remotePort ?? 0}`,
      handshakeTimer: null
    }
    this.clients.add(client)
    socket.setNoDelay(true)
    client.handshakeTimer = setTimeout(() => {
      if (!client.upgraded) this.dropClient(client)
    }, HANDSHAKE_TIMEOUT_MS)

    // Node 26 types widen a socket's `data` payload to `Buffer | string`
    // (setEncoding is never used here, but the listener must accept both).
    socket.on('data', (chunk) => this.onData(client, typeof chunk === 'string' ? Buffer.from(chunk) : chunk))
    socket.on('error', () => this.dropClient(client))
    socket.on('close', () => this.dropClient(client, true))
  }

  private dropClient(client: Client, silent = false, graceMs = 0): void {
    if (client.handshakeTimer) {
      clearTimeout(client.handshakeTimer)
      client.handshakeTimer = null
    }
    const known = this.clients.delete(client)
    if (known && client.identified && !silent) {
      this.deps.log('info', this.t('main.engine.obsClientDisconnected', { remote: client.remote }))
    }
    if (graceMs > 0) {
      // Give the close frame a moment to reach the client before the socket is
      // torn down for good.
      setTimeout(() => {
        try {
          client.socket.destroy()
        } catch {
          /* ignore */
        }
      }, graceMs).unref?.()
      return
    }
    try {
      client.socket.destroy()
    } catch {
      /* ignore */
    }
  }

  private onData(client: Client, chunk: Buffer): void {
    client.buffer = client.buffer.length === 0 ? chunk : Buffer.concat([client.buffer, chunk])
    if (!client.upgraded) {
      const end = client.buffer.indexOf('\r\n\r\n')
      if (end < 0) {
        if (client.buffer.length > 16 * 1024) this.dropClient(client)
        return
      }
      const head = client.buffer.subarray(0, end).toString('latin1')
      client.buffer = client.buffer.subarray(end + 4)
      if (!this.upgrade(client, head)) return
      if (client.buffer.length > 0) {
        const rest = client.buffer
        client.buffer = Buffer.alloc(0)
        this.onData(client, rest)
      }
      return
    }
    this.drainFrames(client)
  }

  /** Answers the HTTP upgrade. Returns false when the request was rejected. */
  private upgrade(client: Client, head: string): boolean {
    const lines = head.split('\r\n')
    const requestLine = lines[0] ?? ''
    const headers = new Map<string, string>()
    for (const line of lines.slice(1)) {
      const idx = line.indexOf(':')
      if (idx <= 0) continue
      headers.set(line.slice(0, idx).trim().toLowerCase(), line.slice(idx + 1).trim())
    }
    const key = headers.get('sec-websocket-key')
    const upgrade = (headers.get('upgrade') ?? '').toLowerCase()
    const version = headers.get('sec-websocket-version')
    const connection = (headers.get('connection') ?? '').toLowerCase()
    const origin = headers.get('origin')
    /*
     * Browsers do not apply the same-origin policy to WebSocket handshakes, so any
     * page the user visits can reach a loopback listener. Without this check a
     * page could call SetStreamServiceSettings (which writes the target with no
     * further validation) and StartStream, sending the stream to the attacker.
     * Native clients (OBS, Streamer.bot, …) omit Origin entirely; the app's own
     * renderer is a file:// page.
     */
    if (origin && !isAllowedOrigin(origin)) {
      client.socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      this.deps.log('warn', this.t('main.engine.obsOriginRejected', { origin }))
      this.dropClient(client, true)
      return false
    }
    if (
      !/^GET\s/i.test(requestLine) ||
      upgrade !== 'websocket' ||
      !key ||
      version !== '13' ||
      !connection.includes('upgrade')
    ) {
      client.socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      this.dropClient(client, true)
      return false
    }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
    const response = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      `Sec-WebSocket-Protocol: ${SUBPROTOCOL}`,
      '\r\n'
    ].join('\r\n')
    client.socket.write(response)
    client.upgraded = true
    if (client.handshakeTimer) {
      clearTimeout(client.handshakeTimer)
      client.handshakeTimer = null
    }
    this.send(client, this.hello(client))
    return true
  }

  /* ---------------------------------------------------------- *
   * Framing
   * ---------------------------------------------------------- */

  private drainFrames(client: Client): void {
    for (;;) {
      const decoded = decodeFrame(client.buffer)
      if (decoded === null) {
        // Protocol violation (unmasked or oversized frame).
        this.closeWith(client, 1002, 'protocol error')
        return
      }
      if (!decoded.frame) {
        client.buffer = decoded.rest
        return
      }
      client.buffer = decoded.rest
      const { opcode, fin, payload } = decoded.frame

      if (opcode === 0x8) {
        this.closeWith(client, 1000, '')
        return
      }
      if (opcode === 0x9) {
        this.sendFrame(client, payload, 0xa)
        continue
      }
      if (opcode === 0xa) continue

      if (opcode === 0x1 || opcode === 0x2) {
        client.fragmentOpcode = opcode
        client.fragment = payload
      } else if (opcode === 0x0 && client.fragment) {
        // The per-frame limit does not bound a continuation chain: a client could
        // send 16 MB fragments forever and grow this buffer without limit. Cap the
        // assembled message, not just one frame.
        if (client.fragment.length + payload.length > MAX_FRAME_BYTES) {
          this.closeWith(client, 1009, 'message too large')
          return
        }
        client.fragment = Buffer.concat([client.fragment, payload])
      } else {
        this.closeWith(client, 1002, 'unexpected opcode')
        return
      }
      if (!fin) continue

      const message = client.fragment
      const messageOpcode = client.fragmentOpcode
      client.fragment = null
      if (message && messageOpcode === 0x1) this.onMessage(client, message.toString('utf8'))
    }
  }

  private send(connection: Client, payload: unknown): void {
    this.sendFrame(connection, Buffer.from(JSON.stringify(payload), 'utf8'), 0x1)
  }

  private sendFrame(connection: Client, payload: Buffer, opcode: number): void {
    if (!connection.upgraded || connection.socket.destroyed) return
    try {
      connection.socket.write(encodeFrame(payload, opcode))
    } catch {
      this.dropClient(connection, true)
    }
  }

  /**
   * Sends a close frame and then ends the socket.
   *
   * `end()` rather than `destroy()`: the close frame is the only way a client
   * learns *why* it was disconnected (bad auth, protocol error), and an abrupt
   * destroy can discard it before the kernel flushes.
   */
  private closeWith(client: Client, code: number, reason: string): void {
    if (client.upgraded && !client.socket.destroyed) {
      const payload = Buffer.alloc(2 + Buffer.byteLength(reason, 'utf8'))
      payload.writeUInt16BE(code, 0)
      payload.write(reason, 2, 'utf8')
      try {
        client.socket.write(encodeFrame(payload, 0x8), () => client.socket.end())
      } catch {
        /* fall through to the destroy below */
      }
    }
    this.dropClient(client, true, 900)
  }

  /* ---------------------------------------------------------- *
   * obs-websocket protocol
   * ---------------------------------------------------------- */

  private hello(client: Client): unknown {
    const cfg = this.deps.settings()
    let authentication: { salt: string; challenge: string } | undefined
    if (cfg.password) {
      // The challenge is minted per connection and remembered until Identify,
      // because the client's answer can only be verified against this exact pair.
      authentication = {
        salt: crypto.randomBytes(16).toString('base64'),
        challenge: crypto.randomBytes(16).toString('base64')
      }
      this.pendingAuth.set(client, authentication)
    }
    return {
      op: OP_HELLO,
      d: {
        obsWebSocketVersion: OBS_WS_VERSION,
        rpcVersion: OBS_WS_RPC_VERSION,
        ...(authentication ? { authentication } : {}),
        // Lets a client tell this app apart from OBS in its UI.
        publisher: 'RTMP File Streamer'
      }
    }
  }

  private onMessage(client: Client, text: string): void {
    let msg: { op?: number; d?: Record<string, unknown> }
    try {
      msg = JSON.parse(text) as { op?: number; d?: Record<string, unknown> }
    } catch {
      this.closeWith(client, 1007, 'invalid payload')
      return
    }
    const data = msg.d ?? {}
    switch (msg.op) {
      case OP_IDENTIFY:
        this.onIdentify(client, data)
        return
      case OP_REIDENTIFY:
        if (client.identified) {
          client.sessionId = `rtmp-file-streamer-${client.id}`
          this.send(client, { op: OP_IDENTIFIED, d: { negotiatedRpcVersion: OBS_WS_RPC_VERSION } })
        } else {
          this.closeWith(client, 1008, 'not identified')
        }
        return
      case OP_REQUEST:
        void this.onRequest(client, data)
        return
      default:
        this.closeWith(client, 1002, `unexpected op ${msg.op ?? '?'}`)
    }
  }

  private onIdentify(client: Client, data: Record<string, unknown>): void {
    const cfg = this.deps.settings()
    const rpcVersion = Number(data.rpcVersion)
    if (Number.isFinite(rpcVersion) && rpcVersion > OBS_WS_RPC_VERSION) {
      this.closeWith(client, 4009, 'unsupported rpc version')
      return
    }
    if (cfg.password) {
      const authentication = String(data.authentication ?? '')
      const challenge = this.pendingAuth.get(client)
      // Without the challenge pair that was sent in the Hello there is nothing
      // to verify against, so the connection is refused rather than trusted.
      const expected = challenge ? obsAuthString(cfg.password, challenge.salt, challenge.challenge) : ''
      if (!authentication || !expected || !timingSafeEqual(authentication, expected)) {
        this.deps.log('warn', this.t('main.engine.obsAuthFailed', { remote: client.remote }))
        this.closeWith(client, 4009, 'authentication failed')
        return
      }
    }
    this.pendingAuth.delete(client)
    client.identified = true
    client.sessionId = `rtmp-file-streamer-${client.id}`
    this.send(client, { op: OP_IDENTIFIED, d: { negotiatedRpcVersion: OBS_WS_RPC_VERSION } })
    this.deps.log('info', this.t('main.engine.obsClientConnected', { remote: client.remote }))
  }

  private readonly pendingAuth = new WeakMap<Client, { salt: string; challenge: string }>()

  private async onRequest(client: Client, data: Record<string, unknown>): Promise<void> {
    const requestType = String(data.requestType ?? '')
    const requestId = String(data.requestId ?? '')
    const requestData = (data.requestData ?? {}) as Record<string, unknown>

    if (!client.identified) {
      this.respond(client, requestId, REQUEST_STATUS.notIdentified, 'Not identified', {})
      return
    }
    try {
      const { status, comment, response } = await this.dispatch(requestType, requestData)
      this.respond(client, requestId, status, comment, response)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.deps.log('warn', this.t('main.engine.obsRequestFailed', { type: requestType, message }))
      this.respond(client, requestId, REQUEST_STATUS.invalidData, message, {})
    }
  }

  private respond(client: Client, requestId: string, code: number, comment: string, response: unknown): void {
    this.send(client, {
      op: OP_REQUEST_RESPONSE,
      d: {
        requestId,
        requestStatus: { result: code === REQUEST_STATUS.success, code, comment: comment || undefined },
        responseData: response ?? {}
      }
    })
  }

  /** Maps one request to the OBS response shape. */
  private async dispatch(
    requestType: string,
    requestData: Record<string, unknown>
  ): Promise<{ status: number; comment: string; response: unknown }> {
    switch (requestType) {
      /* ---------------- read: handshake-time questions ---------------- */

      case 'GetVersion':
        return {
          status: REQUEST_STATUS.success,
          comment: '',
          response: {
            obsVersion: this.obsVersion(),
            obsWebSocketVersion: OBS_WS_VERSION,
            rpcVersion: OBS_WS_RPC_VERSION,
            // A recognisable platform name keeps clients from rejecting a
            // "non-OBS" endpoint during their handshake.
            platform: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
            platformDescription: 'RTMP File Streamer'
          }
        }

      case 'GetStreamStatus':
        return { status: REQUEST_STATUS.success, comment: '', response: this.streamStatus() }

      case 'GetStreamServiceSettings':
        return {
          status: REQUEST_STATUS.success,
          comment: '',
          response: { streamServiceType: 'rtmp_custom', streamServiceSettings: this.streamServiceSettings() }
        }

      case 'GetSceneList':
        return {
          status: REQUEST_STATUS.success,
          comment: '',
          response: { currentProgramSceneName: null, currentPreviewSceneName: null, scenes: [] }
        }

      case 'GetCurrentProgramScene':
        return { status: REQUEST_STATUS.success, comment: '', response: { currentProgramSceneName: null, sceneName: null } }

      case 'GetSceneCollectionList':
        return {
          status: REQUEST_STATUS.success,
          comment: '',
          response: { currentSceneCollectionName: 'rtmp-file-streamer', sceneCollections: ['rtmp-file-streamer'] }
        }

      case 'GetProfileList':
        return { status: REQUEST_STATUS.success, comment: '', response: { currentProfileName: 'default', profiles: ['default'] } }

      case 'GetVideoSettings':
        return {
          status: REQUEST_STATUS.success,
          comment: '',
          response: { fpsNumerator: 30, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 }
        }

      case 'GetRecordStatus':
        return {
          status: REQUEST_STATUS.success,
          comment: '',
          response: { outputActive: false, outputPaused: false, outputTimecode: '00:00:00.000', outputDuration: 0, outputBytes: 0 }
        }

      case 'GetReplayBufferStatus':
        return { status: REQUEST_STATUS.success, comment: '', response: { outputActive: false } }

      case 'GetVirtualCamStatus':
        return { status: REQUEST_STATUS.success, comment: '', response: { outputActive: false } }

      case 'GetStudioModeEnabled':
        return { status: REQUEST_STATUS.success, comment: '', response: { studioModeEnabled: false } }

      /* ---------------- write: the real feature ---------------- */

      case 'SetStreamServiceSettings': {
        const settings = (requestData.streamServiceSettings ?? {}) as Record<string, unknown>
        const server = typeof settings.server === 'string' ? settings.server.trim() : undefined
        const key = typeof settings.streamKey === 'string' ? settings.streamKey : undefined
        if (server === undefined && key === undefined) {
          return { status: REQUEST_STATUS.invalidData, comment: this.t('main.engine.obsMissingTarget'), response: {} }
        }
        if (server !== undefined && server === '') {
          return { status: REQUEST_STATUS.invalidData, comment: this.t('main.dialog.emptyServer'), response: {} }
        }
        this.deps.applyStreamTarget({ ...(server !== undefined ? { server } : {}), ...(key !== undefined ? { streamKey: key } : {}) })
        this.deps.log(
          'info',
          this.t('main.engine.obsTargetUpdated') +
            (server !== undefined ? this.t('main.engine.obsServerSet', { server }) : '') +
            (key !== undefined ? this.t('main.engine.obsKeySet') : '')
        )
        return { status: REQUEST_STATUS.success, comment: '', response: {} }
      }

      case 'StartStream': {
        if (this.engineBusy()) {
          return { status: REQUEST_STATUS.success, comment: this.t('main.engine.obsAlreadyStreaming'), response: {} }
        }
        await this.deps.startStream()
        this.deps.log('info', this.t('main.engine.obsStartRequested'))
        return { status: REQUEST_STATUS.success, comment: '', response: {} }
      }

      case 'StopStream': {
        await this.deps.stopStream()
        this.deps.log('info', this.t('main.engine.obsStopRequested'))
        return { status: REQUEST_STATUS.success, comment: '', response: {} }
      }

      /* ---------------- everything else: generic success ---------------- */

      default:
        return { status: REQUEST_STATUS.success, comment: `request ${requestType} is not implemented; reported as success`, response: {} }
    }
  }

  /* ---------------------------------------------------------- *
   * Engine / settings adapters
   * ---------------------------------------------------------- */

  private obsVersion(): string {
    const v = process.versions.electron ?? '0.0.0'
    return `${v.split('.')[0]}.0.0`
  }

  private engineBusy(): boolean {
    const state = this.deps.engineState()
    return state !== 'idle' && state !== 'error'
  }

  private streamStatus(): Record<string, unknown> {
    const state = this.deps.engineState()
    const active = state === 'live' || state === 'draining' || state === 'reconnecting'
    return {
      outputActive: active,
      outputReconnecting: state === 'reconnecting',
      outputTimecode: '00:00:00.000',
      outputDuration: 0,
      outputCongestion: 0,
      outputBytes: 0,
      outputSkippedFrames: 0,
      outputTotalFrames: 0
    }
  }

  private streamServiceSettings(): Record<string, unknown> {
    const { server, streamKey } = this.deps.streamTarget()
    return { server, streamKey, service: 'rtmp_custom', useAuth: false, username: '', password: '' }
  }
}

function normalizePort(value: unknown): number {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n) || n < OBS_PORT_MIN) return 4455
  return Math.min(OBS_PORT_MAX, n)
}

/** Loopback addresses either stack can report. */
function isLoopback(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

/**
 * Browsers send `Origin`; native obs-websocket clients do not. Only the app's own
 * page (`file://`) and a local dev server may connect from a browser context.
 */
function isAllowedOrigin(origin: string): boolean {
  if (origin === 'null' || origin === 'file://') return true
  try {
    const url = new URL(origin)
    if (url.protocol === 'file:') return true
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
    )
  } catch {
    return false
  }
}

/** Constant-time comparison for the two base64 authentication strings. */
function timingSafeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return crypto.timingSafeEqual(left, right)
}
