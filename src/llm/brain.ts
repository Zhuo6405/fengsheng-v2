import type { Action } from '../engine/types'
import type { GameView } from '../engine/view'
import { buildOptions, wantsLlm, type Option } from './options'
import { chatReplyPrompt, LATEST_PROMPT, systemPrompt, userPrompt, type Msg, type Persona, type PromptVersion } from './prompt'

/** 呼叫語言模型：傳訊息進去，拿回文字（或已解析的物件）。伺服器用 Workers AI，實驗室頁面用 /api/llm。 */
export type ChatFn = (messages: Msg[], opts: { maxTokens: number }) => Promise<unknown>

export interface Parsed {
  choice: number
  think: string
  say: string
  memo: string
}

export interface Trace {
  seat: number
  turn: number
  /** play / accept / hopA / hopB / resp */
  kind: string
  options: string[]
  /** 模型原始回覆（每次嘗試一筆） */
  raw: string[]
  think: string
  choice: number | null
  chosen: string
  say: string
  memo: string
  ms: number
  /** ok＝第一次就合法；retry＝重問一次後合法；fallback＝改由規則式 AI 決定 */
  outcome: 'ok' | 'retry' | 'fallback'
  error?: string
}

const clip = (s: unknown, n: number) =>
  String(s ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n)

/** 從模型回覆取出 JSON。模型有時會加上說明文字、程式碼框或思考過程，這裡都要容忍。 */
export function extractJson(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>
  let s = String(raw ?? '')
  s = s.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, '')
  const a = s.indexOf('{')
  const b = s.lastIndexOf('}')
  if (a >= 0 && b > a) {
    try {
      const j: unknown = JSON.parse(s.slice(a, b + 1))
      if (j && typeof j === 'object') return j as Record<string, unknown>
    } catch {
      /* 往下用寬鬆的方式找 */
    }
  }
  const m = s.match(/"?choice"?\s*[:：]\s*"?(\d+)/)
  return m ? { choice: Number(m[1]) } : null
}

export function parseReply(raw: unknown, nOptions: number): { ok: true; value: Parsed } | { ok: false; error: string } {
  const j = extractJson(raw)
  if (!j) return { ok: false, error: '回覆不是 JSON' }
  const choice = Number(j.choice)
  if (!Number.isInteger(choice)) return { ok: false, error: '缺少 choice 編號' }
  if (choice < 1 || choice > nOptions) return { ok: false, error: `choice=${choice} 超出範圍 1–${nOptions}` }
  return { ok: true, value: { choice, think: clip(j.think, 80), say: clip(j.say, 40), memo: clip(j.memo, 100) } }
}

const rawText = (r: unknown) => (typeof r === 'string' ? r : JSON.stringify(r)).slice(0, 600)

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`逾時（${ms / 1000} 秒）`)), ms)
    p.then(
      (v) => {
        clearTimeout(t)
        resolve(v)
      },
      (e: unknown) => {
        clearTimeout(t)
        reject(e instanceof Error ? e : new Error(String(e)))
      },
    )
  })
}

export interface BrainConfig {
  persona: Persona
  promptVersion?: PromptVersion
  timeoutMs?: number
}

export interface DecideResult {
  /** null＝LLM 沒給出合法答案，請改用規則式 AI */
  action: Action | null
  trace: Trace
  prompt: Msg[]
}

/** 一位 LLM 玩家的大腦：把視角轉成提示詞、檢查回覆、失敗時重問一次。筆記（memo）會帶到下一次決定。 */
export class LlmBrain {
  memo = ''
  private chat: ChatFn
  private cfg: Required<BrainConfig>

  constructor(chat: ChatFn, cfg: BrainConfig) {
    this.chat = chat
    this.cfg = { promptVersion: LATEST_PROMPT, timeoutMs: 12_000, ...cfg }
  }

  wants(v: GameView) {
    return wantsLlm(v) && buildOptions(v).length >= 2
  }

  async decide(v: GameView, recentChat: string[] = []): Promise<DecideResult> {
    const options: Option[] = buildOptions(v, this.cfg.promptVersion >= 6)
    const d = v.decision!
    const kind = d.type === 'priority' ? d.ctx : d.type
    const messages: Msg[] = [
      { role: 'system', content: systemPrompt(this.cfg.persona, this.cfg.promptVersion) },
      { role: 'user', content: userPrompt(v, options, { memo: this.memo, chat: recentChat, pv: this.cfg.promptVersion }) },
    ]
    const trace: Trace = {
      seat: v.me,
      turn: v.turnNo,
      kind,
      options: options.map((o) => o.label),
      raw: [],
      think: '',
      choice: null,
      chosen: '',
      say: '',
      memo: this.memo,
      ms: 0,
      outcome: 'fallback',
    }
    const t0 = Date.now()
    let convo = messages
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const raw = await withTimeout(this.chat(convo, { maxTokens: this.cfg.promptVersion >= 2 ? 160 : 220 }), this.cfg.timeoutMs)
        trace.raw.push(rawText(raw))
        const r = parseReply(raw, options.length)
        if (r.ok) {
          const p = r.value
          if (p.memo) this.memo = p.memo
          Object.assign(trace, { think: p.think, choice: p.choice, chosen: options[p.choice - 1].label, say: p.say, memo: this.memo })
          trace.outcome = attempt === 0 ? 'ok' : 'retry'
          trace.ms = Date.now() - t0
          return { action: options[p.choice - 1].action, trace, prompt: messages }
        }
        trace.error = r.error
        // 重問一次：把錯在哪裡告訴模型
        convo = [
          ...messages,
          { role: 'assistant', content: rawText(raw) },
          { role: 'user', content: `你的回覆不能用（${r.error}）。請只輸出 JSON 物件，choice 必須是 1 到 ${options.length} 的整數。` },
        ]
      } catch (e) {
        trace.error = e instanceof Error ? e.message : String(e)
        break // 逾時或 API 錯誤就不再重試，避免拖慢牌局
      }
    }
    trace.ms = Date.now() - t0
    return { action: null, trace, prompt: messages }
  }

  /** 回應聊天室裡真人說的話 */
  async reply(v: GameView, recentChat: string[]): Promise<string> {
    try {
      const raw = await withTimeout(
        this.chat(
          [
            { role: 'system', content: systemPrompt(this.cfg.persona, this.cfg.promptVersion).split('只輸出一個 JSON')[0] + '只能根據桌面資訊與最近發生的事說話，不要編造。' },
            { role: 'user', content: chatReplyPrompt(v, { memo: this.memo, chat: recentChat }) },
          ],
          { maxTokens: 80 },
        ),
        this.cfg.timeoutMs,
      )
      return clip(extractJson(raw)?.say, 40)
    } catch {
      return ''
    }
  }
}
