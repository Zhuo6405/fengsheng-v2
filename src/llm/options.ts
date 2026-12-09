import { KIND_NAME, METHOD_NAME } from '../engine/data'
import type { Action, Card } from '../engine/types'
import type { GameView } from '../engine/view'

// 把「現在能做的事」列成編號選項。LLM 只回傳編號，不直接產生動作，
// 所以不可能打出不存在的牌或指定不合法的目標。

export interface Option {
  label: string
  action: Action
}

export const seatName = (v: GameView, seat: number) => `${seat + 1}號${v.players[seat].name}${seat === v.me ? '（你）' : ''}`

/** 牌的顏色：黑色就是假情報 */
export const COL: Record<Card['colour'], string> = { red: '紅色', blue: '藍色', black: '黑色（假情報）' }

export const cardName = (c: Card) => `${COL[c.colour]}【${KIND_NAME[c.kind]}】${METHOD_NAME[c.method]}`

/** 這個決定要不要交給 LLM：只挑對勝負影響大的時機，其他交給規則式 AI，節省額度與時間 */
export function wantsLlm(v: GameView): boolean {
  const d = v.decision
  if (!d) return false
  if (d.type === 'play') return true
  if (d.type === 'accept') return !d.forced
  if (d.type !== 'priority') return false
  if (v.legal.length === 0 && v.skills.length === 0) return false
  const t = v.trans
  if (d.ctx === 'hopB') return !!t && t.holder === v.me
  // 傳遞途中只有「要不要翻開角色」可選時不問模型（實測一局裡這種 2 選 1 佔了一半以上的呼叫）
  if (d.ctx === 'hopA') return !!t && v.legal.length > 0 && (t.next === v.me || t.card != null) && t.sender !== v.me
  if (d.ctx === 'resp') {
    const top = v.stack[v.stack.length - 1]
    if (!top) return false
    const below = top.kind === 'counter' ? v.stack.find((x) => x.uid === top.targetRef) : null
    return top.target === v.me || below?.user === v.me
  }
  return false
}

/** 第 6 版：在「傳出情報」的選項後面直接標出這張牌對我方的意義，模型不用自己換算顏色 */
function sendNote(v: GameView, c: Card): string {
  const f = v.players[v.me].faction
  if (f !== 'red' && f !== 'blue') return ''
  if (c.colour === 'black') return '〔假情報：誰收下誰受傷〕'
  if (c.colour === f) return c.method === 'direct' ? '〔我方要的顏色：給隊友才有用〕' : '〔我方要的顏色，但誰都可能收走〕'
  return c.method === 'direct' ? '〔敵方要的顏色：對方若是敵人就幫了他〕' : '〔危險：敵方要的顏色，誰都能收〕'
}

export function buildOptions(v: GameView, annotate = false): Option[] {
  const d = v.decision
  if (!d) return []
  const out: Option[] = []
  const seen = new Set<string>()
  const add = (label: string, action: Action) => {
    if (seen.has(label)) return // 手上有兩張一樣的牌時只列一次
    seen.add(label)
    out.push({ label, action })
  }
  const hand = (id: number) => v.hand.find((c) => c.id === id)!

  if (d.type === 'accept') {
    add('接收這份情報', { type: 'accept' })
    if (!d.forced) add('不接收', { type: 'decline' })
    return out
  }
  if (d.type !== 'play' && d.type !== 'priority') return out

  for (const l of v.legal) {
    const c = hand(l.card)
    const as = l.as ? `（把${cardName(c)}當作鎖定）` : ''
    const base = `使用功能牌【${KIND_NAME[l.kind]}】${as || `（${COL[c.colour]}）`}`
    const act = (target?: number, targetRef?: number): Action => ({ type: 'play_card', card: l.card, target, targetRef, as: l.as ? l.kind : undefined })
    if (l.refs?.length) {
      for (const r of l.refs) {
        if (l.kind === 'counter') {
          const it = v.stack.find((x) => x.uid === r.ref)
          add(`${base}：讓${seatName(v, r.target)}的【${it ? KIND_NAME[it.kind] : '牌'}】無效`, act(r.target, r.ref))
        } else add(`${base}：燒掉${seatName(v, r.target)}面前的一張假情報`, act(r.target, r.ref))
      }
    } else if (l.targets?.length) {
      for (const q of l.targets) add(`${base}：目標${seatName(v, q)}`, act(q))
    } else add(base, act())
  }
  for (const s of v.skills) add(`發動角色技能：${s.label}`, { type: 'use_skill', skill: s.id })

  if (d.type === 'play') {
    const others = v.players.filter((p) => p.seat !== v.me && p.status === 'alive')
    for (const c of v.hand) {
      if (c.method === 'direct') {
        for (const p of others) add(`傳出情報：${cardName(c)}，直達給${seatName(v, p.seat)}${annotate ? sendNote(v, c) : ''}`, { type: 'send', card: c.id, target: p.seat })
      } else {
        add(`傳出情報：${cardName(c)}（${c.method === 'text' ? '翻開' : '蓋著'}依序傳給右手邊）${annotate ? sendNote(v, c) : ''}`, { type: 'send', card: c.id })
      }
    }
  } else add('略過（不用牌）', { type: 'pass' })
  return out
}
