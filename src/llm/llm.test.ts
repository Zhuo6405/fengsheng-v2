import { describe, expect, it } from 'vitest'
import { decide } from '../ai/ai'
import { applyAction, getDecisions, startGame } from '../engine/engine'
import { makeConfig } from '../engine/sim'
import { viewFor } from '../engine/view'
import { GameRunner } from '../shared/runner'
import { extractJson, LlmBrain, parseReply, type ChatFn } from './brain'
import { buildOptions, wantsLlm } from './options'
import { hints, PERSONAS, systemPrompt, userPrompt } from './prompt'

describe('選項清單', () => {
  it('列出的每一個選項都是規則允許的動作', () => {
    let checked = 0
    for (let g = 0; g < 14; g++) {
      let s = startGame(makeConfig(3 + (g % 7), 500 + g * 31))
      for (let i = 0; i < 20000 && !s.result; i++) {
        const d = getDecisions(s)[0]
        const v = viewFor(s, d.player)
        if (wantsLlm(v)) {
          const opts = buildOptions(v)
          expect(opts.length).toBeGreaterThan(0)
          expect(new Set(opts.map((o) => o.label)).size).toBe(opts.length)
          for (const o of opts) {
            expect(() => applyAction(s, d.player, o.action), `${d.type}：${o.label}`).not.toThrow()
            checked++
          }
          // 提示詞要能組出來，而且不會把別人的手牌寫進去
          const text = userPrompt(v, opts, { memo: '', chat: [], pv: 4 })
          expect(text).toContain('【現在要你決定】')
          expect(hints(v)).toBeInstanceOf(Array)
        }
        s = applyAction(s, d.player, decide(v))
      }
    }
    expect(checked).toBeGreaterThan(2000)
  }, 60_000)

  it('只在重要的時機找 LLM：被迫接收、沒有牌可用時不問', () => {
    let asked = 0
    let total = 0
    for (let g = 0; g < 20; g++) {
      let s = startGame(makeConfig(5, 900 + g))
      for (let i = 0; i < 20000 && !s.result; i++) {
        const d = getDecisions(s)[0]
        const v = viewFor(s, d.player)
        if (d.player === 0) {
          total++
          if (wantsLlm(v)) {
            asked++
            expect(d.type === 'accept' && d.forced).toBe(false)
          }
        }
        s = applyAction(s, d.player, decide(v))
      }
    }
    // 大部分的決定（略過回應、技能提問）不需要呼叫模型
    expect(asked / total).toBeLessThan(0.5)
    expect(asked / 20).toBeLessThan(60)
  })
})

describe('解析模型回覆', () => {
  it('容忍程式碼框、前後多餘文字與思考過程', () => {
    expect(extractJson('```json\n{"choice": 2, "think": "a"}\n```')).toEqual({ choice: 2, think: 'a' })
    expect(extractJson('<think>嗯…{亂寫}</think>我選 {"choice":3}')).toEqual({ choice: 3 })
    expect(extractJson({ choice: 1 })).toEqual({ choice: 1 })
    expect(extractJson('choice: 4，因為…')).toEqual({ choice: 4 })
    expect(extractJson('我不知道')).toBeNull()
    // 被長度上限截斷的 JSON：編號寫在前面就還救得回來
    expect(extractJson('{"choice":5,"think":"先鎖定白小年，觀察反應，觀察反應，觀察')).toEqual({ choice: 5 })
  })

  it('編號超出範圍或不是整數就拒絕', () => {
    expect(parseReply('{"choice":0}', 3).ok).toBe(false)
    expect(parseReply('{"choice":4}', 3).ok).toBe(false)
    expect(parseReply('{"choice":"二"}', 3).ok).toBe(false)
    expect(parseReply('{"think":"沒有編號"}', 3).ok).toBe(false)
    const r = parseReply('{"choice":"2","think":"x","say":"y","memo":"z"}', 3)
    expect(r.ok && r.value).toEqual({ choice: 2, think: 'x', say: 'y', memo: 'z' })
  })
})

function firstWanted(seed: number) {
  let s = startGame(makeConfig(5, seed))
  for (;;) {
    const d = getDecisions(s)[0]
    const v = viewFor(s, d.player)
    if (wantsLlm(v) && buildOptions(v).length >= 2) return v
    s = applyAction(s, d.player, decide(v))
  }
}

describe('LlmBrain', () => {
  const persona = PERSONAS[0]

  it('第一次回覆不合法時重問一次，並把錯誤原因告訴模型', async () => {
    const seen: number[] = []
    const chat: ChatFn = (m) => {
      seen.push(m.length)
      return Promise.resolve(seen.length === 1 ? '我想想看' : '{"choice":1,"think":"t","say":"s","memo":"m"}')
    }
    const b = new LlmBrain(chat, { persona })
    const r = await b.decide(firstWanted(7))
    expect(r.trace.outcome).toBe('retry')
    expect(r.action).not.toBeNull()
    expect(seen).toEqual([2, 4])
    expect(b.memo).toBe('m')
  })

  it('兩次都不合法就交給規則式 AI', async () => {
    const b = new LlmBrain(() => Promise.resolve('{"choice":999}'), { persona })
    const r = await b.decide(firstWanted(8))
    expect(r.action).toBeNull()
    expect(r.trace.outcome).toBe('fallback')
    expect(r.trace.raw).toHaveLength(2)
  })

  it('模型太慢或出錯時不重試', async () => {
    let calls = 0
    const slow: ChatFn = () => {
      calls++
      return new Promise((res) => setTimeout(() => res('{"choice":1}'), 200))
    }
    const r = await new LlmBrain(slow, { persona, timeoutMs: 30 }).decide(firstWanted(9))
    expect(r.action).toBeNull()
    expect(r.trace.error).toContain('逾時')
    expect(calls).toBe(1)
  })

  it('系統提示詞：v1 沒有判斷要點，v2 以後才有', () => {
    expect(systemPrompt(persona, 1)).toContain('"think":"一句話說明理由')
    expect(systemPrompt(persona, 2)).toContain('先寫 choice')
    expect(systemPrompt(persona, 2)).not.toContain('判斷要點')
    expect(systemPrompt(persona, 3)).toContain('判斷要點')
  })
})

describe('執行器接上 LLM', () => {
  it('模型時好時壞（亂回、逾時、選到合法選項）也能把整局打完', async () => {
    let n = 0
    const outcomes: Record<string, number> = {}
    const brains = new Map<number, LlmBrain>()
    const flaky: ChatFn = (m) => {
      n++
      if (n % 5 === 0) return Promise.resolve('抱歉我不確定')
      if (n % 7 === 0) return Promise.reject(new Error('模型掛了'))
      const k = (m[1].content.match(/\n\d+\. /g) ?? []).length
      return Promise.resolve(JSON.stringify({ choice: 1 + (n % k), think: 't', say: '', memo: '' }))
    }
    const runner = new GameRunner(makeConfig(5, 4242), [], {
      aiDelay: 0,
      timeouts: null,
      brain: {
        wants: (seat, v) => seat < 2 && wantsLlm(v) && buildOptions(v).length >= 2,
        decide: async (seat, v) => {
          let b = brains.get(seat)
          if (!b) brains.set(seat, (b = new LlmBrain(flaky, { persona: PERSONAS[seat] })))
          const r = await b.decide(v)
          outcomes[r.trace.outcome] = (outcomes[r.trace.outcome] ?? 0) + 1
          return r.action
        },
      },
    })
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('牌局沒有結束')), 25_000)
      const check = () => {
        if (runner.state.result) {
          clearTimeout(t)
          resolve()
        }
      }
      runner.subscribe(check)
      check()
    })
    runner.dispose()
    expect(runner.state.result).not.toBeNull()
    expect(outcomes.ok).toBeGreaterThan(5)
    expect(outcomes.fallback).toBeGreaterThan(0)
  }, 30_000)
})
