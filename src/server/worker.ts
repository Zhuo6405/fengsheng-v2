import { DurableObject } from 'cloudflare:workers'
import { FACTION_SETUPS } from '../engine/data'
import type { Action, GameConfig, GameState } from '../engine/types'
import { viewFor } from '../engine/view'
import { LlmBrain } from '../llm/brain'
import { PERSONAS, type Msg } from '../llm/prompt'
import {
  isCode,
  makeCode,
  normaliseCode,
  type ChatMsg,
  type GamePacket,
  type LlmNote,
  type Member,
  type RoomInfo,
  type RoomSettings,
  type ToClient,
  type ToServer,
} from '../shared/protocol'
import { GameRunner, ONLINE_TIMEOUTS, type Brain } from '../shared/runner'

// ───────────────────────── 入口：靜態網頁、開房、WebSocket ─────────────────────────

interface Env {
  ROOMS: DurableObjectNamespace<Room>
  ASSETS: Fetcher
  /** 選填：Cloudflare TURN 金鑰，讓語音在擋 P2P 的網路也能通 */
  TURN_KEY_ID?: string
  TURN_KEY_API_TOKEN?: string
  /** Workers AI（wrangler.jsonc 的 ai binding） */
  AI?: { run(model: string, input: Record<string, unknown>): Promise<unknown> }
  /** LLM 玩家用的模型；沒設定就用 DEFAULT_MODEL */
  LLM_MODEL?: string
  /** 選填：改用 Groq（OpenAI 相容 API） */
  GROQ_API_KEY?: string
  GROQ_MODEL?: string
  /** 實驗室頁面呼叫 /api/llm 要帶的通行碼，避免額度被亂用 */
  LAB_KEY?: string
}

const DEFAULT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'

/** 本機開發用的假模型（wrangler.local.jsonc 把 LLM_MODEL 設成 fake）：隨機選一個合法選項，偶爾故意答錯 */
function fakeLlm(messages: Msg[]): string {
  const last = messages[messages.length - 1].content
  const n = (messages[1]?.content.match(/\n\d+\. /g) ?? []).length
  if (!n) return JSON.stringify({ say: '（本機假模型）我只是路過的。' })
  if (!last.includes('不能用') && Math.random() < 0.15) return '讓我想一下……'
  const choice = 1 + Math.floor(Math.random() * n)
  return JSON.stringify({ choice, think: '本機假模型隨機選的', say: Math.random() < 0.4 ? `（假模型）我選第 ${choice} 個` : '', memo: '' })
}

function llmModel(env: Env, override?: string): string | null {
  if (env.LLM_MODEL === 'fake') return 'fake（本機假模型）'
  if (env.GROQ_API_KEY) return `groq:${env.GROQ_MODEL ?? 'openai/gpt-oss-120b'}`
  if (env.AI) return override || env.LLM_MODEL || DEFAULT_MODEL
  return null
}

/** 不同模型回傳的格式不一樣，統一取出文字（或已解析好的物件） */
function pickText(r: unknown): unknown {
  const o = r as { response?: unknown; choices?: { message?: { content?: unknown } }[]; result?: { response?: unknown } }
  return o?.response ?? o?.choices?.[0]?.message?.content ?? o?.result?.response ?? r
}

/** 呼叫語言模型。先要求 JSON 格式；模型不支援或達不到時，改成一般文字再試一次。 */
async function runLlm(env: Env, messages: Msg[], maxTokens: number, override?: string): Promise<unknown> {
  if (env.LLM_MODEL === 'fake') {
    await new Promise((r) => setTimeout(r, 300))
    return fakeLlm(messages)
  }
  if (env.GROQ_API_KEY) {
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.GROQ_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: env.GROQ_MODEL ?? 'openai/gpt-oss-120b', messages, max_tokens: maxTokens + 400, temperature: 0.7, response_format: { type: 'json_object' } }),
    })
    if (!r.ok) throw new Error(`Groq ${r.status}: ${(await r.text()).slice(0, 200)}`)
    return pickText(await r.json())
  }
  if (!env.AI) throw new Error('伺服器沒有接上語言模型')
  const model = override || env.LLM_MODEL || DEFAULT_MODEL
  const input = { messages, max_tokens: maxTokens, temperature: 0.7 }
  try {
    return pickText(await env.AI.run(model, { ...input, response_format: { type: 'json_object' } }))
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (!/json|response_format|schema/i.test(msg)) throw e
    return pickText(await env.AI.run(model, input))
  }
}

/** 實驗室頁面用：把提示詞轉給模型，回傳原始回覆與花費時間 */
async function labLlm(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'POST') return new Response('POST only', { status: 405 })
  let body: { key?: string; messages?: Msg[]; maxTokens?: number; model?: string }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'bad json' }, { status: 400 })
  }
  if (!env.LAB_KEY || body.key !== env.LAB_KEY) return Response.json({ error: '通行碼錯誤' }, { status: 403 })
  const messages = (body.messages ?? []).slice(0, 6).map((m) => ({ role: m.role, content: String(m.content).slice(0, 8000) }))
  if (!messages.length) return Response.json({ error: 'no messages' }, { status: 400 })
  const override = typeof body.model === 'string' && /^@(cf|hf)\/[\w./-]+$/.test(body.model) ? body.model : undefined
  const t0 = Date.now()
  try {
    const out = await runLlm(env, messages, Math.min(Number(body.maxTokens) || 220, 400), override)
    return Response.json({ out, ms: Date.now() - t0, model: llmModel(env, override) })
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0, model: llmModel(env, override) }, { status: 502 })
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === '/api/new') return Response.json({ code: makeCode() })
    if (url.pathname === '/api/ice') return iceServers(env)
    if (url.pathname === '/api/llm') return labLlm(req, env)
    if (url.pathname === '/api/llm-info') return Response.json({ model: llmModel(env) })
    const m = url.pathname.match(/^\/ws\/([A-Za-z0-9]+)$/)
    if (m) {
      const code = normaliseCode(m[1])
      if (!isCode(code)) return new Response('bad code', { status: 400 })
      if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 })
      const stub = env.ROOMS.get(env.ROOMS.idFromName(code))
      const u = new URL(req.url)
      u.searchParams.set('code', code)
      return stub.fetch(new Request(u.toString(), req))
    }
    return env.ASSETS.fetch(req)
  },
} satisfies ExportedHandler<Env>

const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }]

/** 語音用的 ICE 伺服器：有設定 TURN 金鑰就產生短期憑證，沒有就只用 STUN */
async function iceServers(env: Env): Promise<Response> {
  if (env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN) {
    try {
      const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 86400 }),
      })
      if (r.ok) {
        const j = (await r.json()) as { iceServers: unknown }
        return Response.json({ iceServers: j.iceServers, turn: true })
      }
    } catch {
      /* 失敗就退回只用 STUN */
    }
  }
  return Response.json({ iceServers: STUN, turn: false })
}

// ───────────────────────── 房間（Durable Object）─────────────────────────

interface Saved {
  code: string
  ownerId: string
  members: Member[]
  settings: RoomSettings
  started: boolean
  config: GameConfig | null
  state: GameState | null
  chat: ChatMsg[]
  gameId: string
  /** 這一局的 LLM 玩家：座位、各自的說話風格與筆記、想法紀錄、已呼叫次數 */
  llm?: { seats: number[]; personas: Record<number, string>; memos: Record<number, string>; notes: LlmNote[]; calls: number }
}

/** 每局最多呼叫幾次模型（超過就全部交給規則式 AI），避免把每日免費額度用完 */
const MAX_LLM_CALLS = 60
const SAY_GAP_MS = 6_000
const REPLY_GAP_MS = 12_000

const GRACE_MS = 15_000
const IDLE_DELETE_MS = 7 * 24 * 3600_000
const AI_NAMES = ['顧曉夢', '李寧玉', '吳志國', '白小年', '金生火', '王田香', '老周', '小方', '龍川']

/**
 * 每個邀請碼對應一個房間物件。遊戲狀態只存在這裡（權威端），
 * 每位玩家只會收到 viewFor(自己座位) 的資料。
 */
export class Room extends DurableObject<Env> {
  private d: Saved | null = null
  private sockets = new Map<WebSocket, string | null>()
  private runner: GameRunner | null = null
  private grace = new Map<string, ReturnType<typeof setTimeout>>()
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private brains = new Map<number, LlmBrain>()
  private lastSay = new Map<number, number>()
  private lastReply = 0

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    void ctx.blockConcurrencyWhile(async () => {
      this.d = (await ctx.storage.get<Saved>('room')) ?? null
      if (this.d) for (const m of this.d.members) m.connected = false
    })
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const code = url.searchParams.get('code') ?? ''
    const create = url.searchParams.get('create') === '1'
    const pair = new WebSocketPair()
    const [client, ws] = Object.values(pair)
    ws.accept()
    if (!this.d && create) {
      this.d = {
        code,
        ownerId: '',
        members: [],
        settings: { count: 5, setupIdx: 0, alliance: false, llm: llmModel(this.env) ? 1 : 0 },
        started: false,
        config: null,
        state: null,
        chat: [],
        gameId: '',
      }
    }
    if (!this.d) {
      this.send(ws, { t: 'rejected', reason: '找不到這個房間，請確認邀請碼。' })
      ws.close(4004, 'no room')
      return new Response(null, { status: 101, webSocket: client })
    }
    this.sockets.set(ws, null)
    void this.ctx.storage.deleteAlarm()
    ws.addEventListener('message', (e) => {
      try {
        this.onMessage(ws, JSON.parse(String(e.data)) as ToServer)
      } catch (err) {
        console.error('bad message', err)
      }
    })
    ws.addEventListener('close', () => this.onClose(ws))
    ws.addEventListener('error', () => this.onClose(ws))
    return new Response(null, { status: 101, webSocket: client })
  }

  /** 房間閒置太久就清掉 */
  async alarm() {
    if (this.sockets.size === 0) {
      this.runner?.dispose()
      this.runner = null
      this.d = null
      await this.ctx.storage.deleteAll()
    }
  }

  // ───────── 傳送 ─────────

  private send(ws: WebSocket, msg: ToClient) {
    try {
      ws.send(JSON.stringify(msg))
    } catch {
      /* 已關閉 */
    }
  }

  private socketsOf(clientId: string) {
    return [...this.sockets].filter(([, id]) => id === clientId).map(([ws]) => ws)
  }

  private broadcastRoom() {
    for (const [ws, id] of this.sockets) if (id) this.send(ws, { t: 'room', room: this.roomInfo(), you: id })
    this.persist()
  }

  private roomInfo(): RoomInfo {
    const d = this.d!
    return {
      code: d.code,
      ownerId: d.ownerId,
      members: d.members.map((m) => ({ ...m })),
      settings: { ...d.settings, llm: d.settings.llm ?? 0 },
      started: d.started,
      llmModel: llmModel(this.env),
    }
  }

  private packetFor(seat: number): GamePacket | null {
    const r = this.runner
    if (!r || !this.d) return null
    return {
      view: viewFor(r.state, seat),
      waitingOn: r.waitingOn(),
      deadline: r.deadline,
      aiControlled: this.d.members.filter((m) => m.seat != null && !r.isHuman(m.seat)).map((m) => m.seat!),
      gameId: this.d.gameId,
      llmSeats: this.d.llm?.seats ?? [],
      thinking: r.thinking,
      llmNotes: r.state.result ? this.d.llm?.notes : undefined,
    }
  }

  private pushGame() {
    if (!this.d) return
    if (this.runner) this.d.state = this.runner.state
    for (const m of this.d.members) {
      const game = this.d.started && m.seat != null ? this.packetFor(m.seat) : null
      for (const ws of this.socketsOf(m.clientId)) this.send(ws, { t: 'game', game })
    }
    this.persist()
  }

  private persist(now = false) {
    stopTimer(this.saveTimer)
    const save = () => {
      if (this.d) void this.ctx.storage.put('room', { ...this.d, chat: this.d.chat.slice(-100) })
    }
    if (now) save()
    else this.saveTimer = setTimeout(save, 800)
  }

  // ───────── 連線 ─────────

  private memberOf(ws: WebSocket) {
    const id = this.sockets.get(ws)
    return id ? (this.d?.members.find((m) => m.clientId === id) ?? null) : null
  }

  private onMessage(ws: WebSocket, msg: ToServer) {
    if (!this.d || !msg || typeof msg !== 'object') return
    if (msg.t === 'ping') return this.send(ws, { t: 'pong' })
    if (msg.t === 'hello') return this.onHello(ws, String(msg.clientId ?? '').slice(0, 40), String(msg.name ?? '').trim().slice(0, 12) || '玩家')
    const m = this.memberOf(ws)
    if (!m) return
    const d = this.d
    const isOwner = m.clientId === d.ownerId
    switch (msg.t) {
      case 'settings':
        if (isOwner && !d.started) this.updateSettings(msg.patch ?? {})
        break
      case 'start':
        if (isOwner && !d.started) this.start()
        break
      case 'backToRoom':
        if (isOwner && d.started && (!this.runner || this.runner.state.result)) this.backToRoom()
        break
      case 'action': {
        if (!this.runner || m.seat == null) return
        const err = this.runner.submit(m.seat, msg.action as Action)
        if (err) this.send(ws, { t: 'error', msg: err })
        break
      }
      case 'chat': {
        const text = String(msg.text ?? '').trim().slice(0, 300)
        if (text) {
          this.pushChat({ id: crypto.randomUUID(), clientId: m.clientId, name: m.name, text, ts: Date.now() })
          this.maybeReply(text)
        }
        break
      }
      case 'voice':
        m.inVoice = !!msg.on
        this.broadcastRoom()
        break
      case 'rtc':
        for (const to of this.socketsOf(String(msg.to))) this.send(to, { t: 'rtc', from: m.clientId, data: msg.data })
        break
    }
  }

  private onHello(ws: WebSocket, clientId: string, name: string) {
    const d = this.d!
    if (!clientId) return
    let m = d.members.find((x) => x.clientId === clientId)
    if (m) {
      const wasOff = !m.connected
      m.connected = true
      stopTimer(this.grace.get(clientId))
      if (wasOff && d.started) this.system(`${m.name} 重新連線。`)
    } else {
      if (d.started) {
        this.send(ws, { t: 'rejected', reason: '這局已經開始了，等下一局再加入。' })
        return ws.close(4003, 'started')
      }
      if (d.members.length >= 9) {
        this.send(ws, { t: 'rejected', reason: '房間已滿（最多 9 人）。' })
        return ws.close(4003, 'full')
      }
      let nm = name
      for (let i = 2; d.members.some((x) => x.name === nm); i++) nm = `${name}${i}`
      m = { clientId, name: nm, connected: true, seat: null, inVoice: false }
      d.members.push(m)
      if (!d.ownerId || !d.members.some((x) => x.clientId === d.ownerId)) d.ownerId = clientId
      if (d.settings.count < d.members.length) d.settings = { ...d.settings, count: d.members.length, setupIdx: 0 }
      this.system(`${nm} 加入房間。`)
    }
    this.sockets.set(ws, clientId)
    this.send(ws, { t: 'chat', msgs: d.chat.slice(-100), replace: true })
    this.ensureRunner()
    if (this.runner && m.seat != null) this.runner.setHuman(m.seat, true)
    this.broadcastRoom()
    this.pushGame()
  }

  private onClose(ws: WebSocket) {
    if (!this.sockets.has(ws)) return
    const id = this.sockets.get(ws)
    this.sockets.delete(ws)
    const d = this.d
    if (!d || !id) return
    const m = d.members.find((x) => x.clientId === id)
    if (!m || this.socketsOf(id).length) return // 同一人還有別的分頁連著
    m.connected = false
    m.inVoice = false
    if (!d.started) {
      d.members = d.members.filter((x) => x !== m)
      if (d.ownerId === id) d.ownerId = d.members[0]?.clientId ?? ''
      this.system(`${m.name} 離開房間。`)
    } else if (m.seat != null) {
      const seat = m.seat
      this.system(`${m.name} 斷線了，${GRACE_MS / 1000} 秒內沒回來會由 AI 代打。`)
      this.grace.set(
        id,
        setTimeout(() => {
          if (!m.connected && this.runner) {
            this.runner.setHuman(seat, false)
            this.system(`${m.name} 由 AI 代打中。`)
          }
        }, GRACE_MS),
      )
    }
    // 沒有人在線：暫停遊戲，等有人回來再繼續
    if (!d.members.some((x) => x.connected)) {
      if (this.runner) d.state = this.runner.state
      this.runner?.dispose()
      this.runner = null
      for (const t of this.grace.values()) stopTimer(t)
      this.persist(true)
      void this.ctx.storage.setAlarm(Date.now() + IDLE_DELETE_MS)
      return
    }
    this.broadcastRoom()
  }

  // ───────── 房間設定與聊天 ─────────

  private updateSettings(p: Partial<RoomSettings>) {
    const d = this.d!
    const next = { ...d.settings, ...p }
    next.count = Math.max(3, Math.min(9, Math.max(Number(next.count) || 3, d.members.length)))
    if (!(next.setupIdx >= 0 && next.setupIdx < FACTION_SETUPS[next.count].length)) next.setupIdx = 0
    if (FACTION_SETUPS[next.count][next.setupIdx][2] < 2) next.alliance = false
    next.alliance = !!next.alliance
    next.llm = llmModel(this.env) ? Math.max(0, Math.min(3, Number(next.llm) || 0, next.count - d.members.length)) : 0
    d.settings = next
    this.broadcastRoom()
  }

  private system(text: string) {
    this.pushChat({ id: crypto.randomUUID(), clientId: null, name: '系統', text, ts: Date.now(), system: true })
  }

  private pushChat(msg: ChatMsg) {
    const d = this.d!
    d.chat.push(msg)
    if (d.chat.length > 300) d.chat = d.chat.slice(-200)
    for (const [ws, id] of this.sockets) if (id) this.send(ws, { t: 'chat', msgs: [msg] })
    this.persist()
  }

  // ───────── 遊戲 ─────────

  private start() {
    const d = this.d!
    const humans = d.members.filter((m) => m.connected)
    const n = Math.max(d.settings.count, humans.length)
    const setups = FACTION_SETUPS[n]
    const factions = setups[Math.min(d.settings.setupIdx, setups.length - 1)]
    d.members = humans
    humans.forEach((m, i) => (m.seat = i))
    const used = new Set(humans.map((m) => m.name))
    const names = AI_NAMES.filter((x) => !used.has(x)).sort(() => Math.random() - 0.5)
    const config: GameConfig = {
      players: [
        ...humans.map((m) => ({ id: m.clientId, name: m.name, isAI: false })),
        ...Array.from({ length: n - humans.length }, (_, i) => ({ id: `ai${i}`, name: names[i] ?? `電腦${i + 1}`, isAI: true })),
      ],
      factions,
      neutralAlliance: d.settings.alliance && factions[2] >= 2,
      seed: (Math.random() * 2 ** 31) | 0,
    }
    d.config = config
    d.state = null
    d.started = true
    d.gameId = crypto.randomUUID()
    // 電腦補位的前幾位交給 LLM，各自抽一種說話風格
    const nLlm = llmModel(this.env) ? Math.max(0, Math.min(d.settings.llm ?? 0, n - humans.length)) : 0
    const seats = Array.from({ length: nLlm }, (_, i) => humans.length + i)
    const styles = [...PERSONAS].sort(() => Math.random() - 0.5)
    d.llm = { seats, personas: Object.fromEntries(seats.map((s, i) => [s, styles[i % styles.length].id])), memos: {}, notes: [], calls: 0 }
    this.brains.clear()
    this.lastSay.clear()
    this.runner?.dispose()
    this.runner = null
    this.ensureRunner()
    const who = seats.map((s) => config.players[s].name).join('、')
    this.system(`遊戲開始！${n} 人局，${n - humans.length} 位電腦補位${nLlm ? `，其中 ${who} 由語言模型（LLM）決定行動，會在聊天室說話` : ''}。`)
    this.broadcastRoom()
    this.pushGame()
  }

  /** 遊戲進行中但記憶體裡沒有執行器時（伺服器重啟、大家都離開過），從存檔接回來 */
  private ensureRunner() {
    const d = this.d!
    if (this.runner || !d.started || !d.config) return
    const seats = d.members.filter((m) => m.seat != null).map((m) => m.seat!)
    this.runner = new GameRunner(d.config, seats, { aiDelay: 750, timeouts: ONLINE_TIMEOUTS, brain: this.makeBrain() }, d.state ?? undefined)
    this.runner.subscribe(() => this.pushGame())
    // 還沒回來的人先給一段時間
    for (const m of d.members) {
      if (m.connected || m.seat == null) continue
      const seat = m.seat
      stopTimer(this.grace.get(m.clientId))
      this.grace.set(
        m.clientId,
        setTimeout(() => {
          if (!m.connected) this.runner?.setHuman(seat, false)
        }, GRACE_MS * 2),
      )
    }
  }

  // ───────── LLM 玩家 ─────────

  private brainOf(seat: number): LlmBrain {
    let b = this.brains.get(seat)
    if (!b) {
      const persona = PERSONAS.find((p) => p.id === this.d?.llm?.personas[seat]) ?? PERSONAS[0]
      b = new LlmBrain((messages, o) => runLlm(this.env, messages, o.maxTokens), { persona, timeoutMs: 10_000 })
      b.memo = this.d?.llm?.memos[seat] ?? ''
      this.brains.set(seat, b)
    }
    return b
  }

  private recentChat() {
    return (this.d?.chat ?? [])
      .filter((c) => !c.system)
      .slice(-6)
      .map((c) => `${c.name}：${c.text}`)
  }

  private makeBrain(): Brain | undefined {
    if (!llmModel(this.env)) return undefined
    return {
      wants: (seat, view) => {
        const l = this.d?.llm
        return !!l && l.seats.includes(seat) && l.calls < MAX_LLM_CALLS && this.brainOf(seat).wants(view)
      },
      decide: async (seat, view) => {
        const l = this.d?.llm
        if (!l) return null
        l.calls++
        const gameId = this.d?.gameId
        const { action, trace } = await this.brainOf(seat).decide(view, this.recentChat())
        if (!this.d || this.d.gameId !== gameId || this.d.llm !== l) return null // 這局已經結束或重開了
        l.memos[seat] = trace.memo
        l.notes.push({
          seat,
          turn: trace.turn,
          kind: trace.kind,
          nOptions: trace.options.length,
          chosen: trace.chosen,
          think: trace.think,
          say: trace.say,
          ms: trace.ms,
          outcome: trace.outcome,
          error: trace.error,
        })
        if (l.notes.length > 120) l.notes.splice(0, l.notes.length - 120)
        if (trace.say) this.llmSay(seat, trace.say)
        return action
      },
    }
  }

  private llmSay(seat: number, text: string) {
    const d = this.d
    const name = d?.config?.players[seat]?.name
    if (!d || !name || !text) return
    const now = Date.now()
    if (now - (this.lastSay.get(seat) ?? 0) < SAY_GAP_MS) return
    // 模型有時會一直講同一句話：和自己最近說過的重複就不送出
    const mine = d.chat.filter((c) => c.clientId === `llm:${seat}`).slice(-4)
    if (mine.some((c) => c.text.includes(text) || text.includes(c.text))) return
    this.lastSay.set(seat, now)
    this.pushChat({ id: crypto.randomUUID(), clientId: `llm:${seat}`, name, text, ts: now, llm: true })
  }

  /** 真人在聊天室說話時，讓一位 LLM 玩家回一句（有冷卻時間，並計入每局的呼叫上限） */
  private maybeReply(text: string) {
    const d = this.d
    const l = d?.llm
    const r = this.runner
    if (!d || !l || !r || !d.started || r.state.result || l.calls >= MAX_LLM_CALLS) return
    const alive = l.seats.filter((s) => r.state.players[s]?.status === 'alive')
    if (!alive.length || Date.now() - this.lastReply < REPLY_GAP_MS) return
    this.lastReply = Date.now()
    const named = alive.find((s) => text.includes(r.state.players[s].name))
    const seat = named ?? alive[Math.floor(Math.random() * alive.length)]
    l.calls++
    const gameId = d.gameId
    void this.brainOf(seat)
      .reply(viewFor(r.state, seat), this.recentChat())
      .then((say) => {
        if (say && this.d?.gameId === gameId && this.d.started) {
          this.lastSay.delete(seat)
          this.llmSay(seat, say)
        }
      })
  }

  private backToRoom() {
    const d = this.d!
    this.runner?.dispose()
    this.runner = null
    d.started = false
    d.config = null
    d.state = null
    d.llm = undefined
    this.brains.clear()
    for (const t of this.grace.values()) stopTimer(t)
    d.members = d.members.filter((m) => m.connected)
    d.members.forEach((m) => (m.seat = null))
    if (!d.members.some((m) => m.clientId === d.ownerId)) d.ownerId = d.members[0]?.clientId ?? ''
    this.broadcastRoom()
    this.pushGame()
  }
}

/** 兼容瀏覽器、Node 與 Workers 的計時器型別 */
function stopTimer(t: ReturnType<typeof setTimeout> | undefined) {
  if (t !== undefined) clearTimeout(t)
}
