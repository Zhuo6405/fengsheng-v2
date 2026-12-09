import { decide } from '../ai/ai'
import { applyAction, getDecisions, RuleError, startGame } from '../engine/engine'
import type { Action, Decision, GameConfig, GameState } from '../engine/types'
import { viewFor, type GameView } from '../engine/view'

/** 非同步的決策來源（LLM 玩家）。回傳 null 代表這次交給規則式 AI。 */
export interface Brain {
  wants(seat: number, view: GameView): boolean
  decide(seat: number, view: GameView): Promise<Action | null>
}

export interface RunnerOpts {
  /** AI 每一步之間的延遲（毫秒），讓人看得清楚 */
  aiDelay: number
  /** 真人每種決定的時間限制；null 代表不限時（單機） */
  timeouts: Partial<Record<Decision['type'], number>> | null
  /** 選填：LLM 玩家。只有伺服器上的連線房間會提供。 */
  brain?: Brain
}

export const ONLINE_TIMEOUTS: RunnerOpts['timeouts'] = {
  choose_character: 60_000,
  play: 90_000,
  priority: 20_000,
  accept: 30_000,
  ask: 30_000,
}

/**
 * 執行一局遊戲：持有權威狀態、排程 AI、計時真人決定。
 * 單機與房主（P2P 權威端）都用它。真人斷線時可以 setHuman(seat, false) 讓 AI 代打。
 */
export class GameRunner {
  state: GameState
  deadline: number | null = null
  private human = new Set<number>()
  private aiTimer: ReturnType<typeof setTimeout> | undefined
  private humanTimer: ReturnType<typeof setTimeout> | undefined
  private subs = new Set<() => void>()
  private disposed = false
  /** 正在等 LLM 回覆的座位（給畫面顯示「思考中」） */
  thinking: number | null = null
  /** 每次狀態改變就加一，用來丟掉過期的 LLM 回覆 */
  private epoch = 0
  private thinkingEpoch = -1

  private opts: RunnerOpts

  constructor(config: GameConfig, humans: number[], opts: RunnerOpts, initial?: GameState) {
    this.opts = opts
    this.state = initial ?? startGame(config)
    humans.forEach((h) => this.human.add(h))
    this.schedule()
  }

  subscribe(fn: () => void) {
    this.subs.add(fn)
    return () => {
      this.subs.delete(fn)
    }
  }

  private emit() {
    for (const fn of this.subs) fn()
  }

  isHuman(seat: number) {
    return this.human.has(seat)
  }

  setHuman(seat: number, on: boolean) {
    if (on === this.human.has(seat)) return
    if (on) this.human.add(seat)
    else this.human.delete(seat)
    this.schedule()
    this.emit()
  }

  /** 真人送出動作；回傳錯誤訊息或 null */
  submit(seat: number, a: Action): string | null {
    if (this.disposed) return '遊戲已結束'
    try {
      this.state = applyAction(this.state, seat, a)
    } catch (e) {
      if (e instanceof RuleError) return e.message
      throw e
    }
    this.epoch++
    this.schedule()
    this.emit()
    return null
  }

  waitingOn(): number[] {
    return getDecisions(this.state).map((d) => d.player)
  }

  dispose() {
    this.disposed = true
    stopTimer(this.aiTimer)
    stopTimer(this.humanTimer)
    this.subs.clear()
  }

  private schedule() {
    stopTimer(this.aiTimer)
    stopTimer(this.humanTimer)
    this.deadline = null
    if (this.thinking != null && this.thinkingEpoch !== this.epoch) this.thinking = null
    if (this.disposed || this.state.result) return
    const decs = getDecisions(this.state)

    const humanDecs = decs.filter((d) => this.human.has(d.player))
    if (humanDecs.length && this.opts.timeouts) {
      const ms = this.opts.timeouts[humanDecs[0].type]
      if (ms) {
        this.deadline = Date.now() + ms
        this.humanTimer = setTimeout(() => this.autoAct(), ms)
      }
    }

    // 挑角色是大家同時進行：AI 一起選完
    const aiChoose = decs.filter((d) => d.type === 'choose_character' && !this.human.has(d.player))
    if (aiChoose.length) {
      this.aiTimer = setTimeout(() => {
        for (const d of aiChoose) this.applyFor(d.player, (s) => decide(viewFor(s, d.player)))
        this.schedule()
        this.emit()
      }, 80)
      return
    }

    const d = decs[0]
    if (!d || this.human.has(d.player)) return
    const brain = this.opts.brain
    if (brain && d.type !== 'choose_character') {
      const view = viewFor(this.state, d.player)
      if (brain.wants(d.player, view)) return this.askBrain(brain, d.player, view)
    }
    const delay = d.type === 'priority' ? this.opts.aiDelay * 0.8 : this.opts.aiDelay
    this.aiTimer = setTimeout(() => {
      this.applyFor(d.player, (s) => decide(viewFor(s, d.player)))
      this.schedule()
      this.emit()
    }, delay)
  }

  /** 問 LLM；回覆不合法、逾時或牌局已經往前走了，就改用規則式 AI */
  private askBrain(brain: Brain, seat: number, view: GameView) {
    if (this.thinking === seat && this.thinkingEpoch === this.epoch) return // 已經在問了
    const epoch = this.epoch
    this.thinking = seat
    this.thinkingEpoch = epoch
    const done = (a: Action | null) => {
      if (this.disposed || this.epoch !== epoch || this.thinkingEpoch !== epoch) return
      this.thinking = null
      if (this.human.has(seat)) return // 真人回來接手了
      this.applyFor(seat, (s) => a ?? decide(viewFor(s, seat)), true)
      this.schedule()
      this.emit()
    }
    brain.decide(seat, view).then(done, () => done(null))
    this.emit()
  }

  /** 真人逾時：回應時機直接略過，其他交給 AI 判斷 */
  private autoAct() {
    for (const d of getDecisions(this.state).filter((x) => this.human.has(x.player))) {
      this.applyFor(d.player, (s) => (d.type === 'priority' ? { type: 'pass' } : decide(viewFor(s, d.player))))
    }
    this.schedule()
    this.emit()
  }

  private applyFor(seat: number, pick: (s: GameState) => Action, retryWithRules = false): void {
    if (!getDecisions(this.state).some((x) => x.player === seat)) return
    this.epoch++
    try {
      this.state = applyAction(this.state, seat, pick(this.state))
    } catch (e) {
      if (retryWithRules) {
        this.applyFor(seat, (s) => decide(viewFor(s, seat)))
        return
      }
      // AI 理論上不會出錯；萬一出錯就略過，避免整局卡住
      console.error('AI 動作失敗', e)
      try {
        this.state = applyAction(this.state, seat, { type: 'pass' })
      } catch {
        /* 無法略過的決定會在下次排程重試 */
      }
    }
  }
}

/** 兼容瀏覽器、Node 與 Workers 的計時器型別 */
function stopTimer(t: ReturnType<typeof setTimeout> | undefined) {
  if (t !== undefined) clearTimeout(t)
}
