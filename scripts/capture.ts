// 對線上網站做實測並截圖／錄影（在 GitHub Actions 上執行，見 .github/workflows/capture.yml）
// MODE=lab ：開實驗室頁面跑指定的提示詞版本，存截圖與每一步的結果
// MODE=game：開一個真的房間，一位「真人」（由規則式 AI 代按）加上 LLM 玩家打完整局，全程錄影
import { mkdirSync, writeFileSync } from 'node:fs'
import { chromium, type Page } from 'playwright'
import { decide } from '../src/ai/ai'
import type { ChatMsg, GamePacket, RoomInfo, ToClient, ToServer } from '../src/shared/protocol'

const BASE = process.env.BASE ?? 'https://fengsheng.zhuo6405.workers.dev'
const MODE = process.env.MODE ?? 'lab'
const OUT = process.env.OUT ?? 'capture-out'
const num = (k: string, d: number) => Number(process.env[k] || d)
mkdirSync(OUT, { recursive: true })
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const GL = ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']

async function lab() {
  const pv = num('PV', 2)
  const seed = num('SEED', 11)
  const tag = `lab-v${pv}-seed${seed}`
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 })
  await page.goto(`${BASE}/?lab`)
  const field = (label: string) => page.locator('.lab-form label', { hasText: label }).locator('input,select')
  await field('通行碼').fill(process.env.LAB_KEY ?? 'fengsheng-lab')
  await field('起始 seed').fill(String(seed))
  await field('提示詞版本').selectOption(String(pv))
  await field('每局最多呼叫').fill(String(num('MAXCALLS', 10)))
  await field('局數').fill(String(num('GAMES', 1)))
  await field('人數').selectOption(String(num('PLAYERS', 5)))
  if (process.env.MODEL) await field('模型').fill(process.env.MODEL)
  await page.getByRole('button', { name: '開始' }).click()
  await page.waitForFunction(() => /^(完成|已停止)/.test(document.querySelector('#lab-status')?.textContent ?? ''), null, { timeout: 25 * 60_000 })
  await page.getByRole('button', { name: '算對照組' }).click()
  await wait(1500)
  await page.screenshot({ path: `${OUT}/${tag}-top.png` })
  await page.screenshot({ path: `${OUT}/${tag}-full.png`, fullPage: true })
  const data = await page.evaluate(() => ({
    status: document.querySelector('#lab-status')?.textContent,
    total: document.querySelector('#lab-total')?.textContent,
    summary: (document.querySelector('#lab-summary') as HTMLElement | null)?.innerText,
    steps: [...document.querySelectorAll('.lab-steps li')].map((li) => ({
      head: li.querySelector('h3')?.textContent,
      body: (li.querySelector('p') as HTMLElement | null)?.innerText,
      raw: li.querySelectorAll('pre')[0]?.textContent,
      prompt: li.querySelectorAll('pre')[1]?.textContent,
    })),
  }))
  writeFileSync(`${OUT}/${tag}.json`, JSON.stringify(data, null, 2))
  // 展開一筆失敗（沒有就第一筆）的原始回覆與提示詞，各截一張
  const bad = page.locator('.lab-steps li.is-fallback').first()
  const li = (await bad.count()) ? bad : page.locator('.lab-steps li').first()
  if (await li.count()) {
    await li.locator('details').nth(0).locator('summary').click()
    await li.scrollIntoViewIfNeeded()
    await li.screenshot({ path: `${OUT}/${tag}-raw.png` })
    const first = page.locator('.lab-steps li').nth(Math.min(2, (await page.locator('.lab-steps li').count()) - 1))
    await first.locator('details').nth(1).locator('summary').click()
    await first.screenshot({ path: `${OUT}/${tag}-prompt.png` })
  }
  console.log(data.status, '\n', data.total)
  await browser.close()
}

class Bot {
  ws!: WebSocket
  room: RoomInfo | null = null
  game: GamePacket | null = null
  chat: ChatMsg[] = []
  lastKey = ''
  constructor(
    readonly name: string,
    readonly clientId: string,
    readonly delay: number,
  ) {}
  connect(code: string, create = false) {
    return new Promise<void>((resolve) => {
      this.ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws/${code}${create ? '?create=1' : ''}`)
      this.ws.onopen = () => {
        this.send({ t: 'hello', clientId: this.clientId, name: this.name })
        setInterval(() => this.send({ t: 'ping' }), 20_000)
        resolve()
      }
      this.ws.onmessage = (e) => this.on(JSON.parse(String(e.data)) as ToClient)
    })
  }
  send(m: ToServer) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m))
  }
  on(m: ToClient) {
    if (m.t === 'room') this.room = m.room
    if (m.t === 'chat') this.chat = m.replace ? m.msgs : [...this.chat, ...m.msgs]
    if (m.t === 'game') {
      this.game = m.game
      const v = m.game?.view
      if (!v?.decision || v.result) return
      const key = `${v.log.length}-${JSON.stringify(v.decision)}`
      if (key === this.lastKey) return
      this.lastKey = key
      // 回應時機按得快、出牌與收情報慢一點，看起來像真人
      const ms = v.decision.type === 'priority' ? 500 : this.delay
      setTimeout(() => {
        // 同一個決定還在等我（同一位玩家開第二個分頁時，伺服器會重送一份內容相同的資料）
        const now = this.game?.view
        if (now?.decision && `${now.log.length}-${JSON.stringify(now.decision)}` === key) this.send({ t: 'action', action: decide(now) })
      }, ms)
    }
  }
}

async function until(f: () => boolean, ms: number, what: string) {
  const t0 = Date.now()
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error(`逾時：${what}`)
    await wait(100)
  }
}

async function game() {
  const players = num('PLAYERS', 5)
  const llm = num('LLM', 2)
  const { code } = (await (await fetch(`${BASE}/api/new`)).json()) as { code: string }
  const id = `capture-${Date.now()}`
  const bot = new Bot('阿卓', id, 2200)
  await bot.connect(code, true)
  await until(() => !!bot.room, 10_000, '建立房間')
  bot.send({ t: 'settings', patch: { count: players, setupIdx: 0, llm } })
  await until(() => bot.room?.settings.count === players && bot.room.settings.llm === llm, 10_000, '房間設定')
  console.log('房號', code, '模型', bot.room!.llmModel)

  const browser = await chromium.launch({ args: GL })
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: `${OUT}/video`, size: { width: 1280, height: 720 } } })
  // 用同一個瀏覽器 id 進房：畫面就是這位玩家看到的樣子，出手由上面的 bot 代按
  await ctx.addInitScript((cid) => {
    localStorage.setItem('fs2-client', cid)
    localStorage.setItem('fs-name', '阿卓')
    localStorage.setItem('fs2-view', 'overview')
  }, id)
  const page = await ctx.newPage()
  let shots = 0
  const shot = async (name: string, p: Page = page) => {
    await p.screenshot({ path: `${OUT}/game-${String(++shots).padStart(2, '0')}-${name}.png` })
  }
  await page.goto(`${BASE}/?room=${code}`)
  await page.getByRole('button', { name: '加入房間' }).click()
  await page.getByText('LLM 玩家（電腦補位').waitFor({ timeout: 20_000 })
  await wait(4000)
  await shot('room')

  bot.send({ t: 'start' })
  await until(() => !!bot.game, 15_000, '開始遊戲')
  await page
    .locator('canvas')
    .first()
    .waitFor({ timeout: 90_000 })
    .catch(async (e: unknown) => {
      await shot('no-canvas')
      console.log(await page.locator('body').innerText())
      throw e
    })
  await wait(5000)
  await shot('table')

  const lines = ['大家好，這局有 AI 玩家對吧？', '剛剛那份情報是誰不收的，很可疑喔', '我是好人，別把假情報傳給我', '你們覺得誰是軍情局的？', '快贏了，再一張']
  let said = 0
  let lastSay = Date.now()
  let lastShot = Date.now()
  let sawThink = false
  let sawLlmChat = 0
  const openChat = async () => {
    const tab = page.getByRole('tab', { name: /聊天/ })
    if (await tab.count()) await tab.click().catch(() => {})
  }
  const t0 = Date.now()
  while (!bot.game?.view.result && Date.now() - t0 < num('MAX_MIN', 14) * 60_000) {
    await wait(400)
    const g = bot.game
    if (!g) continue
    if (!sawThink && g.thinking != null) {
      sawThink = true
      await wait(300)
      await shot('thinking')
    }
    const llmChat = bot.chat.filter((c) => c.llm).length
    if (llmChat > sawLlmChat && Date.now() - lastShot > 6000 && shots < 22) {
      sawLlmChat = llmChat
      await openChat()
      await wait(500)
      await shot('chat')
      lastShot = Date.now()
    }
    if (said < lines.length && Date.now() - lastSay > 35_000 && g.view.turnNo >= 2) {
      const name = g.llmSeats.length ? g.view.players[g.llmSeats[said % g.llmSeats.length]].name : ''
      bot.send({ t: 'chat', text: said % 2 === 1 && name ? `${name}，${lines[said]}` : lines[said] })
      said++
      lastSay = Date.now()
    }
    if (Date.now() - lastShot > 45_000 && shots < 22) {
      await shot('play')
      lastShot = Date.now()
    }
  }
  await wait(2500)
  await shot('result')
  const notes = page.locator('.llm-notes summary')
  if (await notes.count()) {
    await notes.click()
    await wait(600)
    await shot('notes')
    await page.locator('.result').screenshot({ path: `${OUT}/game-notes-panel.png` })
    // 慢慢往下捲，讓錄影帶到每一筆想法
    for (let i = 0; i < 8; i++) {
      await page.locator('.llm-notes ol').evaluate((el) => el.scrollBy({ top: 220, behavior: 'smooth' }))
      await wait(1400)
      if (i === 2 || i === 5) await shot('notes-more')
    }
  }
  const g = bot.game!
  writeFileSync(
    `${OUT}/game.json`,
    JSON.stringify(
      {
        code,
        model: bot.room!.llmModel,
        seconds: Math.round((Date.now() - t0) / 1000),
        result: g.view.result,
        players: g.view.players.map((p) => ({ seat: p.seat, name: p.name, faction: p.faction, character: p.character, status: p.status, llm: g.llmSeats.includes(p.seat) })),
        turns: g.view.turnNo,
        notes: g.llmNotes,
        chat: bot.chat.filter((c) => !c.system).map((c) => ({ name: c.name, llm: !!c.llm, text: c.text })),
        log: g.view.log.map((l) => l.text),
      },
      null,
      2,
    ),
  )
  console.log('結果：', g.view.result?.reason ?? '未結束', '｜回合', g.view.turnNo, '｜LLM 決定', g.llmNotes?.length, '｜LLM 發言', bot.chat.filter((c) => c.llm).length)
  await ctx.close()
  await browser.close()
}

await (MODE === 'game' ? game() : lab())
process.exit(0)
