import { CHAR_BY_ID, COLOUR_NAME, FACTION_NAME, KIND_NAME, METHOD_NAME } from '../engine/data'
import type { Card } from '../engine/types'
import type { GameView } from '../engine/view'
import { cardName, COL, seatName, type Option } from './options'

export interface Persona {
  id: string
  name: string
  style: string
}

export const PERSONAS: Persona[] = [
  { id: 'calm', name: '冷靜分析型', style: '說話簡短、只講看得到的證據，語氣平穩' },
  { id: 'fox', name: '老江湖', style: '語氣輕鬆、愛開玩笑，喜歡虛張聲勢、套別人的話' },
  { id: 'shy', name: '謹慎新人', style: '語氣客氣、有點緊張，常常裝無辜、撇清關係' },
]

export interface Msg {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** 提示詞版本：每次調整都加一版，實驗室可以切換比較 */
export type PromptVersion = 1 | 2 | 3 | 4 | 5 | 6
export const LATEST_PROMPT: PromptVersion = 6

const RULES = `你正在玩隱藏身份桌遊《風聲》，你是其中一位玩家。規則重點：
- 身份保密。潛伏戰線（紅）：任一位成員面前集滿 3 張紅色情報，全隊獲勝。軍情局（藍）：任一位成員面前集滿 3 張藍色情報，全隊獲勝。特工：獨自完成角色卡上的機密任務。
- 任何人面前累積 3 張假情報（黑色）就死亡。
- 每回合：可以先用功能牌，最後必須從手牌傳出一張當情報。當情報時只看顏色（紅、藍、假）。
- 傳遞方式：密電＝蓋著依序傳；文本＝翻開依序傳（大家看得到顏色）；直達＝蓋著交給指定的人，他不收就退回給傳出者。
- 情報傳到面前可以選擇收或不收；被鎖定、或情報繞一圈回到傳出者時必須收。
- 功能牌：鎖定（指定的人必須收這回合的情報）、調虎離山（指定的人這次被跳過）、截獲（別人回合直接拿走傳遞中的情報）、退回（情報改往反方向傳）、破譯（先偷看內容再決定）、燒毀（燒掉任一人一張假情報）、識破（讓別人剛用的牌無效）、試探（看對方反應猜身份）、真偽莫辨（每人隨機拿一張情報）。`

/** 第 2 版的輸出格式：編號放最前面、欄位更短。第 1 版實測時 think 常常寫不完，寫到長度上限還沒輪到 choice。 */
const OUTPUT2 = `只輸出一個 JSON 物件，欄位順序固定，先寫 choice：
{"choice":選項編號,"think":"理由，一句話，最多 30 字","say":"在聊天室公開說的一句話，最多 20 字","memo":"筆記：你懷疑誰、依據是什麼，最多 40 字"}
規定：
- think 只寫一句就停，不要重複、不要列出所有可能。
- say 大約每兩三次決定說一句，要符合你的說話風格，可以試探、喊冤、帶風向；不要重複自己在聊天室說過的話；這次不想說就給空字串。
- 只能根據「最近發生的事」與桌面資訊推理，不要編造沒發生過的事。`

/** 第 6 版：看完第二場線上對局後補的（理由夾英文、聊天把自己要的顏色講出來、每句都開口） */
const OUTPUT6 = `補充規定：
- think、say、memo 一律用繁體中文。
- say 是說給所有人聽的：絕對不要說出你要哪一種顏色、你不要哪一種顏色、或「我方」是誰。大約每三次決定才說一句。`

const OUTPUT = `只輸出一個 JSON 物件，不要有其他文字：
{"think":"一句話說明理由（40 字內）","choice":選項編號,"say":"要在聊天室公開說的一句話（25 字內，沒話說就留空字串）","memo":"給之後的自己看的筆記：你懷疑誰是敵是友、依據是什麼（60 字內）"}`

const intelStr = (cards: Card[]) => {
  const n = (col: Card['colour']) => cards.filter((c) => c.colour === col).length
  return `紅${n('red')} 藍${n('blue')} 假${n('black')}`
}

export function systemPrompt(persona: Persona, pv: PromptVersion): string {
  const parts = [RULES]
  if (pv >= 3) parts.push(pv >= 5 ? `${STRATEGY}\n${STRATEGY5}` : STRATEGY)
  parts.push(`你的說話風格：${persona.name}——${persona.style}。聊天內容是公開的，可以虛張聲勢或誤導，但用繁體中文、不要洩漏你實際的身份牌。`)
  parts.push(pv >= 2 ? OUTPUT2 : OUTPUT)
  if (pv >= 6) parts.push(OUTPUT6)
  return parts.join('\n\n')
}

/** 第 3 版加入的判斷要點 */
const STRATEGY = `判斷要點：
- 先看「你的目標」，每一步都問：這個選項讓我方更接近 3 張同色情報嗎？會不會把我方顏色送給敵人？
- 假情報是武器：傳給你懷疑的敵人，不要傳給可能的隊友，更不要自己收。
- 你面前已經有 2 張假情報時，看不到內容的情報一律不收（除非被迫）。
- 蓋著的情報有風險：傳出者若可能是隊友才考慮收；文本看得到顏色，就照顏色決定。
- 推理線索：誰願意收什麼顏色、誰把假情報直達給誰、誰救了誰。
- 傳出情報後本回合就結束，所以想用的功能牌要先用；但功能牌留在手上當情報也有價值，沒有明確好處就不要亂用。`

/** 第 5 版：看完第一場線上對局後補的兩條（模型把敵方顏色的情報用密電傳出去「測試反應」） */
const STRATEGY5 = `- 敵方要的顏色不要用密電或文本傳出去（誰都能收，等於幫敵人）。必須傳時，優先傳我方顏色給可能的隊友，或把假情報直達給敵人。
- 「測試反應」不是傳出情報的好理由；每傳一張都要說得出它對我方有什麼好處。`

export function situation(v: GameView): string {
  const me = v.players[v.me]
  const lines: string[] = []
  const ch = me.character ? CHAR_BY_ID[me.character] : null
  const goal =
    me.faction === 'red'
      ? '讓任一位潛伏戰線成員（包含你）面前集滿 3 張紅色情報'
      : me.faction === 'blue'
        ? '讓任一位軍情局成員（包含你）面前集滿 3 張藍色情報'
        : `獨自完成機密任務：${ch?.missionText ?? '（未知）'}`
  lines.push(`【你】${seatName(v, v.me)}，身份：${me.faction ? FACTION_NAME[me.faction] : '未知'}。你的目標：${goal}。`)
  if (ch) lines.push(`你的角色：${ch.name}（${me.charFaceUp ? '已翻開' : '蓋著，別人不知道'}）。技能：${ch.skills.join('；')}`)
  lines.push(`本局 ${v.players.length} 人：潛伏戰線 ${v.factions[0]} 人、軍情局 ${v.factions[1]} 人、特工 ${v.factions[2]} 人。第 ${v.turnNo} 回合，現在是${seatName(v, v.active)}的回合。`)
  lines.push('')
  lines.push('【桌面】（面前情報＝已收下的情報）')
  for (const p of v.players) {
    const tags: string[] = []
    if (p.status !== 'alive') tags.push('已出局')
    if (v.locks.includes(p.seat)) tags.push('本回合被鎖定')
    if (v.diverts.includes(p.seat)) tags.push('本回合被調虎離山')
    if (p.faction && p.seat !== v.me) tags.push(`身份已公開：${FACTION_NAME[p.faction]}`)
    const c = p.character && p.seat !== v.me ? `，角色${CHAR_BY_ID[p.character]?.name ?? ''}` : ''
    lines.push(`- ${seatName(v, p.seat)}：面前情報 ${intelStr(p.intel)}，手牌 ${p.handCount} 張${c}${tags.length ? `（${tags.join('、')}）` : ''}`)
  }
  const t = v.trans
  if (t) {
    lines.push('')
    const content = t.card ? `你看得到內容：${COL[t.card.colour]}情報` : '蓋著，你看不到內容'
    const to = t.method === 'direct' && t.target != null ? `，直達給${seatName(v, t.target)}` : ''
    lines.push(`【傳遞中的情報】${seatName(v, t.sender)}以${METHOD_NAME[t.method]}傳出${to}；目前在${seatName(v, t.holder)}面前；${content}。${t.method !== 'direct' ? `下一位是${seatName(v, t.next)}。` : ''}`)
  }
  if (v.stack.length) {
    lines.push('')
    lines.push('【等待結算的功能牌】（最後一張最先生效）')
    for (const it of v.stack) lines.push(`- ${seatName(v, it.user)}使用【${KIND_NAME[it.kind]}】${it.target != null ? `，目標${seatName(v, it.target)}` : ''}`)
  }
  lines.push('')
  lines.push(`【你的手牌】${v.hand.length ? v.hand.map(cardName).join('、') : '（沒有）'}`)
  const log = v.log.slice(-14)
  if (log.length) {
    lines.push('')
    lines.push('【最近發生的事】')
    for (const l of log) lines.push(`- ${l.vis ? '（僅你知道）' : ''}${l.text}`)
  }
  return lines.join('\n')
}

/** 第 4 版加入：由程式先把桌面整理成幾句重點（都是從公開資訊算出來的，推測的部分會標明） */
export function hints(v: GameView): string[] {
  const me = v.players[v.me]
  const n = (cards: Card[], col: Card['colour']) => cards.filter((c) => c.colour === col).length
  const out: string[] = []
  const mine = me.faction === 'red' || me.faction === 'blue' ? me.faction : null
  const theirs = mine === 'red' ? 'blue' : mine === 'blue' ? 'red' : null
  const black = n(me.intel, 'black')
  if (mine) out.push(`你要的顏色是${COLOUR_NAME[mine]}色。你面前已有 ${n(me.intel, mine)} 張，再收 ${Math.max(0, 3 - n(me.intel, mine))} 張就獲勝。`)
  if (black >= 2) out.push('危險：你面前已有 2 張假情報，再收 1 張就死亡。看不到內容的情報不要收。')
  else if (black === 1) out.push('你面前有 1 張假情報，還能再承受 1 張。')
  for (const p of v.players) {
    if (p.seat === v.me || p.status !== 'alive') continue
    const who = seatName(v, p.seat)
    if (n(p.intel, 'black') >= 2) out.push(`${who}已有 2 張假情報，再收 1 張就死亡。`)
    if (!mine || !theirs) continue
    const a = n(p.intel, mine)
    const b = n(p.intel, theirs)
    if (b >= 2) out.push(`${who}已收 ${b} 張${COLOUR_NAME[theirs]}色情報：很可能是敵人，再讓他收到 1 張${COLOUR_NAME[theirs]}色你就輸了。`)
    else if (a >= 2) out.push(`${who}已收 ${a} 張${COLOUR_NAME[mine]}色情報：很可能是隊友，再讓他收到 1 張${COLOUR_NAME[mine]}色你們就獲勝。`)
    else if (a > b) out.push(`${who}收過${COLOUR_NAME[mine]}色情報：推測偏向隊友。`)
    else if (b > a) out.push(`${who}收過${COLOUR_NAME[theirs]}色情報：推測偏向敵人。`)
  }
  if (mine && theirs && v.decision?.type === 'play') {
    out.push(`你的手牌：${COL[mine]} ${n(v.hand, mine)} 張（我方要的）、${COL[theirs]} ${n(v.hand, theirs)} 張（敵方要的）、黑色假情報 ${n(v.hand, 'black')} 張。`)
  }
  const t = v.trans
  if (t?.card && mine) {
    const c = t.card.colour
    out.push(`傳遞中的情報是${COL[c]}：${c === mine ? '正是你方要的顏色' : c === 'black' ? '是假情報，收下的人會受傷' : '是敵方要的顏色'}。`)
  }
  return out
}

const ASKING: Record<string, string> = {
  play: '現在是你的出牌階段。選一張功能牌使用（用完還會再問你），或選一張手牌傳出當情報（傳出後出牌階段結束）。',
  accept: '情報傳到你面前了，你要不要接收？',
  hopA: '情報正在傳遞途中，你可以插入功能牌，或略過。',
  hopB: '情報傳到你面前，決定收不收之前，你可以先用功能牌，或略過。',
  resp: '有人剛使用了功能牌，你可以用識破讓它無效，或略過。',
}

export function userPrompt(v: GameView, options: Option[], extra: { memo: string; chat: string[]; pv?: PromptVersion }): string {
  const d = v.decision!
  const key = d.type === 'priority' ? d.ctx : d.type
  const parts = [situation(v)]
  if ((extra.pv ?? LATEST_PROMPT) >= 4) {
    const h = hints(v)
    if (h.length) parts.push(`【局勢整理】\n${h.map((x) => `- ${x}`).join('\n')}`)
  }
  if (extra.chat.length) parts.push(`【聊天室最近的發言】\n${extra.chat.map((c) => `- ${c}`).join('\n')}`)
  if (extra.memo) parts.push(`【你之前的筆記】${extra.memo}`)
  parts.push(`【現在要你決定】${ASKING[key] ?? ''}\n${options.map((o, i) => `${i + 1}. ${o.label}`).join('\n')}`)
  parts.push(`請從 1 到 ${options.length} 選一個編號。`)
  return parts.join('\n\n')
}

export function chatReplyPrompt(v: GameView, extra: { memo: string; chat: string[] }): string {
  return [
    situation(v),
    `【聊天室最近的發言】\n${extra.chat.map((c) => `- ${c}`).join('\n')}`,
    extra.memo ? `【你之前的筆記】${extra.memo}` : '',
    '有玩家在聊天室說話了。用你的說話風格回一句（25 字內），要針對他說的內容回應、反問或把懷疑引到別人身上，可以提到桌面上看得到的事；不要重複你自己說過的話。只輸出 JSON：{"say":"你要說的話"}',
  ]
    .filter(Boolean)
    .join('\n\n')
}
