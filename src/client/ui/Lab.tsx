import { useRef, useState } from 'react'
import { decide } from '../../ai/ai'
import { FACTION_NAME, FACTION_SETUPS } from '../../engine/data'
import { applyAction, getDecisions, RuleError, startGame } from '../../engine/engine'
import type { GameConfig, GameState } from '../../engine/types'
import { viewFor } from '../../engine/view'
import { LlmBrain, type ChatFn, type Trace } from '../../llm/brain'
import { LATEST_PROMPT, PERSONAS, type Msg, type PromptVersion } from '../../llm/prompt'

// LLM 實驗室：在瀏覽器裡跑規則引擎，讓 0 號位由語言模型決定，其他座位用規則式 AI。
// 每一步都列出送給模型的提示詞、模型的原始回覆與檢查結果，用來調整提示詞與比較版本。

const NAMES = ['LLM 玩家', '李寧玉', '吳志國', '白小年', '金生火', '王田香', '老周']

interface Step {
  trace: Trace
  prompt: Msg[]
}

interface GameSummary {
  seed: number
  llmFaction: string
  winner: string
  llmWon: boolean
  turns: number
  calls: number
  ok: number
  retry: number
  fallback: number
  avgMs: number
}

function config(n: number, seed: number): GameConfig {
  return {
    players: Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: NAMES[i] ?? `玩家${i + 1}`, isAI: true })),
    factions: FACTION_SETUPS[n][0],
    neutralAlliance: false,
    seed,
  }
}

function summarise(s: GameState, seed: number, steps: Step[]): GameSummary {
  const r = s.result
  const d = r?.declarer
  const by = (o: Trace['outcome']) => steps.filter((x) => x.trace.outcome === o).length
  return {
    seed,
    llmFaction: FACTION_NAME[s.players[0].faction],
    winner: !r ? '未結束（達到呼叫上限）' : d == null ? '平手' : FACTION_NAME[s.players[d].faction],
    llmWon: !!r?.winners.includes(0),
    turns: s.turnNo,
    calls: steps.length,
    ok: by('ok'),
    retry: by('retry'),
    fallback: by('fallback'),
    avgMs: steps.length ? Math.round(steps.reduce((a, x) => a + x.trace.ms, 0) / steps.length) : 0,
  }
}

/** 規則式 AI 坐 0 號位的勝率（對照組），不需要呼叫模型 */
function baseline(n: number, games: number) {
  let wins = 0
  for (let g = 0; g < games; g++) {
    let s = startGame(config(n, 1000 + g * 7919))
    for (let i = 0; i < 20000 && !s.result; i++) {
      const d = getDecisions(s)[0]
      if (!d) break
      s = applyAction(s, d.player, decide(viewFor(s, d.player)))
    }
    if (s.result?.winners.includes(0)) wins++
  }
  return wins
}

export function Lab() {
  const [key, setKey] = useState(() => localStorage.getItem('fs2-lab-key') ?? '')
  const [seed, setSeed] = useState(1)
  const [n, setN] = useState(5)
  const [pv, setPv] = useState<PromptVersion>(LATEST_PROMPT)
  const [model, setModel] = useState('')
  const [maxCalls, setMaxCalls] = useState(8)
  const [games, setGames] = useState(1)
  const [steps, setSteps] = useState<Step[]>([])
  const [sums, setSums] = useState<GameSummary[]>([])
  const [status, setStatus] = useState('')
  const [usedModel, setUsedModel] = useState('')
  const [base, setBase] = useState('')
  const stop = useRef(false)
  const busy = status.startsWith('執行中')

  const chat: ChatFn = async (messages, o) => {
    const r = await fetch('/api/llm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, messages, maxTokens: o.maxTokens, model: model.trim() || undefined }),
    })
    const j = (await r.json()) as { out?: unknown; error?: string; model?: string }
    if (j.model) setUsedModel(j.model)
    if (!r.ok || j.error) throw new Error(j.error ?? `HTTP ${r.status}`)
    return j.out
  }

  const run = async () => {
    localStorage.setItem('fs2-lab-key', key)
    stop.current = false
    setSteps([])
    setSums([])
    const all: GameSummary[] = []
    for (let g = 0; g < games && !stop.current; g++) {
      const sd = seed + g
      setStatus(`執行中：第 ${g + 1}/${games} 局（seed ${sd}）`)
      const brain = new LlmBrain(chat, { persona: PERSONAS[sd % PERSONAS.length], promptVersion: pv, timeoutMs: 20_000 })
      let s = startGame(config(n, sd))
      const mine: Step[] = []
      for (let i = 0; i < 20000 && !s.result && !stop.current; i++) {
        const d = getDecisions(s)[0]
        if (!d) break
        const view = viewFor(s, d.player)
        let action = null
        if (d.player === 0 && d.type !== 'choose_character' && brain.wants(view)) {
          if (mine.length >= maxCalls) break
          const r = await brain.decide(view)
          mine.push({ trace: r.trace, prompt: r.prompt })
          setSteps((x) => [...x, { trace: r.trace, prompt: r.prompt }])
          action = r.action
        }
        try {
          s = applyAction(s, d.player, action ?? decide(view))
        } catch (e) {
          if (!(e instanceof RuleError)) throw e
          s = applyAction(s, d.player, decide(view))
        }
      }
      all.push(summarise(s, sd, mine))
      setSums([...all])
    }
    setStatus(stop.current ? '已停止' : '完成')
  }

  const total = sums.reduce(
    (a, x) => ({ calls: a.calls + x.calls, ok: a.ok + x.ok, retry: a.retry + x.retry, fallback: a.fallback + x.fallback, won: a.won + (x.llmWon ? 1 : 0), ms: a.ms + x.avgMs * x.calls }),
    { calls: 0, ok: 0, retry: 0, fallback: 0, won: 0, ms: 0 },
  )

  return (
    <main className="lab">
      <h1>風聲 LLM 實驗室</h1>
      <p className="muted">
        0 號位由語言模型決定，其他座位是規則式 AI。規則引擎在你的瀏覽器裡執行，只有提示詞會送到伺服器上的模型。
        <a href="./"> 回到遊戲</a>
      </p>
      <div className="lab-form">
        <label>
          通行碼
          <input value={key} onChange={(e) => setKey(e.target.value)} />
        </label>
        <label>
          起始 seed
          <input type="number" value={seed} onChange={(e) => setSeed(Number(e.target.value))} />
        </label>
        <label>
          人數
          <select value={n} onChange={(e) => setN(Number(e.target.value))}>
            {[3, 4, 5, 6, 7].map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </label>
        <label>
          提示詞版本
          <select value={pv} onChange={(e) => setPv(Number(e.target.value) as PromptVersion)}>
            <option value={1}>v1 只有規則</option>
            <option value={2}>v2 編號先寫、限制長度</option>
            <option value={3}>v3 加判斷要點</option>
            <option value={4}>v4 加局勢整理</option>
            <option value={5}>v5 依實戰再修正</option>
            <option value={6}>v6 選項加註、發言不洩密</option>
          </select>
        </label>
        <label>
          每局最多呼叫
          <input type="number" value={maxCalls} onChange={(e) => setMaxCalls(Number(e.target.value))} />
        </label>
        <label>
          局數
          <input type="number" value={games} onChange={(e) => setGames(Number(e.target.value))} />
        </label>
        <label className="wide">
          模型（留空用伺服器預設）
          <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="@cf/..." />
        </label>
        <button type="button" className="primary" disabled={busy || !key} onClick={() => void run()}>
          開始
        </button>
        <button type="button" disabled={!busy} onClick={() => (stop.current = true)}>
          停止
        </button>
        <button type="button" disabled={busy} onClick={() => setBase(`規則式 AI 坐 0 號位：${n} 人局 300 局勝 ${baseline(n, 300)} 局`)}>
          算對照組
        </button>
      </div>
      <p id="lab-status">
        {status}
        {usedModel && `．模型 ${usedModel}`}
        {base && `．${base}`}
      </p>

      {sums.length > 0 && (
        <>
          <table className="lab-table" id="lab-summary">
            <thead>
              <tr>
                <th>seed</th>
                <th>LLM 身份</th>
                <th>勝方</th>
                <th>LLM 贏</th>
                <th>回合</th>
                <th>呼叫</th>
                <th>一次合法</th>
                <th>重問後合法</th>
                <th>改用規則</th>
                <th>平均毫秒</th>
              </tr>
            </thead>
            <tbody>
              {sums.map((x) => (
                <tr key={x.seed}>
                  <td>{x.seed}</td>
                  <td>{x.llmFaction}</td>
                  <td>{x.winner}</td>
                  <td>{x.llmWon ? '是' : '否'}</td>
                  <td>{x.turns}</td>
                  <td>{x.calls}</td>
                  <td>{x.ok}</td>
                  <td>{x.retry}</td>
                  <td>{x.fallback}</td>
                  <td>{x.avgMs}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p id="lab-total">
            合計：{sums.length} 局，LLM 贏 {total.won} 局；呼叫 {total.calls} 次，一次合法 {total.ok}、重問後合法 {total.retry}、改用規則 {total.fallback}；平均{' '}
            {total.calls ? Math.round(total.ms / total.calls) : 0} 毫秒
          </p>
        </>
      )}

      <ol className="lab-steps">
        {steps.map(({ trace: t, prompt }, i) => (
          <li key={i} className={t.outcome === 'fallback' ? 'is-fallback' : ''}>
            <h3>
              #{i + 1}．第 {t.turn} 回合．{t.kind}．{t.options.length} 個選項．{t.ms} 毫秒．{t.outcome}
            </h3>
            {t.outcome === 'fallback' ? (
              <p>沒有可用答案：{t.error}</p>
            ) : (
              <p>
                <b>選 {t.choice}</b>：{t.chosen}
                <br />
                <b>理由</b>：{t.think}
                <br />
                <b>發言</b>：{t.say || '（無）'}
                <br />
                <b>筆記</b>：{t.memo || '（無）'}
              </p>
            )}
            <details>
              <summary>模型原始回覆</summary>
              <pre>{t.raw.join('\n--- 重問後 ---\n') || '（沒有回覆）'}</pre>
            </details>
            <details>
              <summary>送給模型的提示詞</summary>
              <pre>{prompt.map((m) => `［${m.role}］\n${m.content}`).join('\n\n')}</pre>
            </details>
          </li>
        ))}
      </ol>
    </main>
  )
}
