import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { Plugin, usePlugin } from "@opencode/plugin/tui"

// Sidebar prompt history: hovering marks a row, clicking a row jumps the transcript to that
// prompt, clicking the History title opens the full prompts in a session panel.
type Entry = {
  id: string
  created: number
  full: string
  raw: string
}

type PromptRow = {
  id: string
  index: number
  time: string
  day: string
  text: string
  raw: string
}

const DEFAULT_ROWS = 12
// Sidebar content is ~34 columns; "> 5 13:37  " takes 11 of them.
const DEFAULT_MAX_CHARS = 20
// The message endpoint paginates; walk it newest first and stop once enough prompts land.
const PAGE_SIZE = 200
const MAX_PAGES = 12
const MAX_PROMPTS = 100
const PANEL_ID = "prompt-history.view"
const SIDEBAR_REFRESH_MS = 1000
const PANEL_REFRESH_MS = 5000
// Title row sentinel: no messageID can collide with it.
const TITLE_ROW = "prompt-history.title"
// Host id of the bottom slack box it grows so a near-tail prompt can still sit at the top.
const SLACK_ID = "session-navigation-slack"
// A jump is only done once the row sits at the viewport top, so every round is
// scroll -> one layout pass -> verify.
const JUMP_ROUND_MS = 60
const JUMP_ROUNDS = 3
const JUMP_POLL_MS = 80
// Quiet-period budgets: mounting every row is one layout pass, paging history is I/O bound.
const JUMP_SETTLE_MS = 1200
const JUMP_LOAD_MS = 4000
const LEFT_BUTTON = 0

function positive(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

function clock(created: number): string {
  if (!Number.isFinite(created) || created <= 0) return "--:--"
  const date = new Date(created)
  const hh = String(date.getHours()).padStart(2, "0")
  const mm = String(date.getMinutes()).padStart(2, "0")
  return `${hh}:${mm}`
}

// Fixed 5-column group label: rows carry only the clock time, so the date moves to its own line.
function dayLabel(created: number): string {
  if (!Number.isFinite(created) || created <= 0) return "------"
  const date = new Date(created)
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

// User prompts carry a flat text field; content parts cover older message shapes.
function promptText(message: any): string {
  if (typeof message?.text === "string") return message.text
  const parts = Array.isArray(message?.content) ? message.content : []
  const part = parts.find((entry: any) => entry?.type === "text")
  return typeof part?.text === "string" ? part.text : ""
}

function entries(messages: any[]): Entry[] {
  const list: Entry[] = []
  for (const message of messages ?? []) {
    if (message?.type !== "user") continue
    const id = String(message?.id ?? "")
    const raw = promptText(message).trim()
    if (id.length === 0 || raw.length === 0) continue
    list.push({
      id,
      created: typeof message?.time?.created === "number" ? message.time.created : 0,
      // Sidebar rows must stay on one screen line; raw keeps the panel faithful.
      full: raw.replace(/\s+/g, " "),
      raw,
    })
  }
  return list
}

function merge(left: Entry[], right: Entry[]): Entry[] {
  const byID = new Map<string, Entry>()
  for (const entry of left) byID.set(entry.id, entry)
  for (const entry of right) if (!byID.has(entry.id)) byID.set(entry.id, entry)
  return [...byID.values()].sort((a, b) => a.created - b.created)
}

function toRows(list: Entry[], maxChars: number): PromptRow[] {
  return list.map((entry, position) => ({
    id: entry.id,
    index: position + 1,
    time: clock(entry.created),
    day: dayLabel(entry.created),
    text: entry.full.length > maxChars ? `${entry.full.slice(0, maxChars - 1).trimEnd()}…` : entry.full,
    raw: entry.raw,
  }))
}

// Rows rebuild on every refresh tick; holding the previous array while the labels match keeps
// the For loop from recreating the row renderables under the mouse.
function sameRows(left: PromptRow[], right: PromptRow[]): boolean {
  if (left.length !== right.length) return false
  return left.every((row, position) => {
    const other = right[position]
    return (
      row.id === other.id &&
      row.index === other.index &&
      row.time === other.time &&
      row.day === other.day &&
      row.text === other.text &&
      row.raw === other.raw
    )
  })
}

// Group heads in display order. A single-day list gets none, so no prompt line is traded away.
function dayBreaks(rows: PromptRow[]): boolean[] {
  if (new Set(rows.map((row) => row.day)).size < 2) return rows.map(() => false)
  return rows.map((row, position) => position === 0 || rows[position - 1].day !== row.day)
}

function dayLine(day: string): string {
  return `── ${day} ──`
}

function cacheEntries(context: any, sessionID: string): Entry[] {
  try {
    return entries(context.data.session.message.list(sessionID) ?? [])
  } catch {
    return []
  }
}

async function serverEntries(context: any, sessionID: string): Promise<Entry[]> {
  const collected: Entry[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    // order and cursor are mutually exclusive on this endpoint.
    const params: any = { sessionID, limit: String(PAGE_SIZE) }
    if (cursor) params.cursor = cursor
    else params.order = "desc"
    // The generated client puts the message list under the top-level message namespace.
    const list = context.client?.message?.list ?? context.client?.session?.message?.list
    const response = await list(params)
    collected.push(...entries(response?.data ?? []))
    if (collected.length >= MAX_PROMPTS) break
    const next = response?.cursor?.next
    if (typeof next !== "string" || next.length === 0 || next === cursor) break
    cursor = next
  }
  return collected
}

// Reactive prompt list for the calling component: the TUI cache only holds a window of a
// resumed session's messages, so the paged server list is the source of truth and the cache
// only contributes prompts that are not persisted yet.
function usePromptEntries(props: { sessionID: () => string; refreshMs: number }): () => Entry[] {
  const context = usePlugin()
  const [revision, setRevision] = createSignal(0)
  const [remote, setRemote] = createSignal<{ sessionID: string; list: Entry[] } | null>(null)
  const [count, setCount] = createSignal(-1)

  const merged = createMemo<Entry[]>(() => {
    revision()
    const id = props.sessionID()
    if (!id) return []
    const stored = remote()
    const server = stored && stored.sessionID === id ? stored.list : []
    return merge(cacheEntries(context, id), server)
  })

  const load = async (id: string) => {
    if (!id) return
    try {
      await context.data.session.message.sync(id)
    } catch {
      // Cache sync is best effort; the server read below still fills the list.
    }
    try {
      setRemote({ sessionID: id, list: await serverEntries(context, id) })
    } catch {
      setRemote({ sessionID: id, list: [] })
    }
    setRevision((value) => value + 1)
  }

  createEffect(() => {
    void load(props.sessionID())
  })

  const stopEvents = context.data.listen((event: any) => {
    const type = String(event?.details?.type ?? event?.type ?? "")
    if (/message|prompt/i.test(type)) setRevision((value) => value + 1)
  })
  onCleanup(() => {
    if (typeof stopEvents === "function") stopEvents()
  })

  // The tick both catches prompt events the filter above misses and re-reads the server
  // whenever the merged prompt count moves, which is when a new prompt lands.
  const timer = setInterval(() => {
    const id = props.sessionID()
    if (!id) return
    const total = merged().length
    if (total !== count()) {
      setCount(total)
      void load(id)
      return
    }
    setRevision((value) => value + 1)
  }, props.refreshMs)
  onCleanup(() => clearInterval(timer))

  return merged
}

// The alert dialog body is one unscrolled <text>, so long prompts clip out of reach;
// the session panel is host-resized by its drag handle and hosts a scrollable copy.
function openPanel(context: any) {
  const opened = context.ui.panel.open(PANEL_ID)
  if (opened === false) {
    context.ui.toast.show({ message: "Prompt history needs a session", variant: "info" })
  }
}

function childNodes(node: any): any[] {
  if (!node || node.isDestroyed) return []
  if (typeof node.getChildren === "function") return node.getChildren()
  return Array.isArray(node.children) ? node.children : []
}

// The session view keys rendered transcript rows by messageID (user prompts) or part ref, and
// its bottom slack box by SLACK_ID.
function findById(node: any, id: string, depth = 0): any {
  if (depth > 96) return
  for (const child of childNodes(node)) {
    if (child?.id === id) return child
    const nested = findById(child, id, depth + 1)
    if (nested) return nested
  }
}

function scrollOf(node: any): any {
  for (let parent = node?.parent; parent; parent = parent.parent) {
    if (typeof parent.scrollTo === "function" && parent.viewport) return parent
  }
}

// node.y is screen-absolute, so scrollTop + node.y - viewport.y is the content offset that puts
// the prompt at the top of the transcript viewport.
function offsetOf(scroll: any, node: any): number {
  return Math.max(0, (scroll.scrollTop ?? 0) + node.y - (scroll.viewport?.y ?? 0))
}

// Host jump recipe (session view He): slack = top + viewportHeight - (scrollHeight - slack) so a
// prompt near the tail can still be pinned at the top, sticky off, then scrollTo.
function revealPrompt(context: any, messageID: string): boolean {
  const root = context.renderer?.root
  const row = findById(root, messageID)
  const scroll = scrollOf(row)
  if (!row || !scroll) return false
  const slack = findById(root, SLACK_ID)
  const held = typeof slack?.height === "number" ? slack.height : 0
  const top = offsetOf(scroll, row)
  const need = Math.max(0, Math.ceil(top + (scroll.viewport?.height ?? 0) - ((scroll.scrollHeight ?? 0) - held)))
  if (slack) slack.height = need
  // Without a mounted slack box the tail cannot be lifted; the host pass below mounts one.
  else if (need > 0) return false
  scroll.stickyScroll = false
  scroll.scrollTo(top)
  return true
}

function pinnedAtTop(context: any, messageID: string): boolean {
  const row = findById(context.renderer?.root, messageID)
  const scroll = scrollOf(row)
  if (!row || !scroll) return false
  return Math.abs(row.y - (scroll.viewport?.y ?? 0)) <= 2
}

// The transcript is by far the tallest scroll region next to the sidebar and prompt panel.
function tallestScroll(node: any, depth = 0): any {
  if (!node || node.isDestroyed || depth > 96) return
  let best = typeof node.scrollTo === "function" && node.viewport ? node : undefined
  for (const child of childNodes(node)) {
    const nested = tallestScroll(child, depth + 1)
    if (nested && (!best || (nested.scrollHeight ?? 0) > (best.scrollHeight ?? 0))) best = nested
  }
  return best
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function dispatch(context: any, command: string): void {
  try {
    context.keymap.dispatch(command)
  } catch {
    // Hosts without the command fall through to the toast at the end of the jump.
  }
}

// Scroll, let one layout pass land, then verify twice: the host keeps scrolling after it
// publishes, so a single check can be taken by a row that only sits at the top for one frame.
async function revealUntilPinned(context: any, messageID: string, rounds: number): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) {
    if (!revealPrompt(context, messageID)) return false
    await sleep(JUMP_ROUND_MS)
    if (!pinnedAtTop(context, messageID)) continue
    await sleep(JUMP_ROUND_MS)
    if (pinnedAtTop(context, messageID)) return true
  }
  return false
}

function rowPresent(context: any, messageID: string): boolean {
  return !!findById(context.renderer?.root, messageID)
}

// The host's own pass scrolls after publishing; the transcript must stop moving before a scroll
// of ours survives.
async function settled(context: any, budget: number): Promise<void> {
  let previous = ""
  let steady = 0
  for (let waited = 0; waited < budget && steady < 3; waited += JUMP_POLL_MS) {
    const scroll = tallestScroll(context.renderer?.root)
    const state = `${scroll?.scrollTop ?? -1}/${scroll?.scrollHeight ?? -1}`
    steady = state === previous ? steady + 1 : 0
    previous = state
    await sleep(JUMP_POLL_MS)
  }
}

let jumpToken = 0

// Resolves true only when the row ends up pinned, so the caller can mark that prompt as selected.
async function jumpToPrompt(context: any, messageID: string): Promise<boolean> {
  const token = ++jumpToken
  if (await revealUntilPinned(context, messageID, JUMP_ROUNDS)) return true
  if (token !== jumpToken) return false
  // Rows exist only while rendered, so an off-window prompt has no renderable to target:
  // session.messages_last_user runs the host render-all pass over what the store holds and mounts
  // the slack box the tail needs.
  dispatch(context, "session.messages_last_user")
  await settled(context, JUMP_SETTLE_MS)
  if (rowPresent(context, messageID) && (await revealUntilPinned(context, messageID, JUMP_ROUNDS))) return true
  if (token !== jumpToken) return false
  // The prompt is older than the store window: page the history in, then render everything again.
  dispatch(context, "session.first")
  await settled(context, JUMP_LOAD_MS)
  if (token !== jumpToken) return false
  dispatch(context, "session.messages_last_user")
  await settled(context, JUMP_SETTLE_MS)
  if (rowPresent(context, messageID) && (await revealUntilPinned(context, messageID, JUMP_ROUNDS))) return true
  context.ui.toast.show({ message: "Prompt is not in the transcript", variant: "info" })
  return false
}

function PromptPanel(props: { panel: any; newestFirst: boolean }) {
  const context = usePlugin()
  const sessionID = (): string => {
    const routed = props.panel?.sessionID
    if (typeof routed === "string" && routed.length > 0) return routed
    const route = context.ui?.router?.current?.()
    return typeof route?.sessionID === "string" ? route.sessionID : ""
  }

  const merged = usePromptEntries({ sessionID, refreshMs: PANEL_REFRESH_MS })
  const blocks = createMemo<PromptRow[]>(
    () => {
      const list = toRows(merged(), Number.MAX_SAFE_INTEGER)
      if (list.length === 0) return []
      return props.newestFirst ? [...list].reverse() : list
    },
    [],
    { equals: sameRows },
  )
  const panelBreaks = createMemo(() => dayBreaks(blocks()))

  context.keymap.layer(() => ({
    commands: [
      { id: "prompt-history.fullscreen", title: "Toggle prompt full screen", bind: "f", run: props.panel.toggleFullscreen },
      // The host leaves the panel open on Escape. A layer command resolves one sequence string:
      // bind/bindings arrays silently bind nothing, so the second key needs its own command.
      { id: "prompt-history.close", title: "Close prompt panel", bind: "escape", run: props.panel.close },
      { id: "prompt-history.close-backspace", title: "Close prompt panel", bind: "backspace", run: props.panel.close },
    ],
  }))

  return (
    <box flexGrow={1} minHeight={0} gap={1}>
      <text fg={context.theme?.text?.base}>
        <b>History</b>
        {" · f full screen · esc/backspace close"}
      </text>
      <scrollbox
        flexGrow={1}
        minHeight={0}
        verticalScrollbarOptions={{
          backgroundColor: context.theme?.background?.raised?.base,
          foregroundColor: context.theme?.scrollbar?.base,
        }}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <box gap={1}>
          <Show when={blocks().length > 0} fallback={<text fg={context.theme?.text?.muted}>no prompts yet</text>}>
            <For each={blocks()}>
              {(block, position) => (
                <box gap={0}>
                  <Show when={panelBreaks()[position()]}>
                    <text fg={context.theme?.text?.base}>{dayLine(block.day)}</text>
                  </Show>
                  <text fg={context.theme?.text?.muted}>{`#${block.index}  ${block.time}`}</text>
                  <text fg={context.theme?.text?.base}>{block.raw}</text>
                </box>
              )}
            </For>
          </Show>
        </box>
      </scrollbox>
    </box>
  )
}

function PromptList(props: {
  sessionID: string
  maxChars: number
  newestFirst: boolean
  open: () => void
}) {
  const context = usePlugin()

  // The slot input can lag behind tab switches, so the route is the primary source.
  const sessionID = (): string => {
    const route = context.ui?.router?.current?.()
    const routed = route?.sessionID ?? route?.data?.sessionID
    if (typeof routed === "string" && routed.length > 0) return routed
    return typeof props.sessionID === "string" ? props.sessionID : ""
  }

  const merged = usePromptEntries({ sessionID, refreshMs: SIDEBAR_REFRESH_MS })
  const rows = createMemo<PromptRow[]>(
    () => {
      const list = toRows(merged(), props.maxChars)
      if (list.length === 0) return []
      return props.newestFirst ? [...list].reverse() : list
    },
    [],
    { equals: sameRows },
  )
  const breaks = createMemo(() => dayBreaks(rows()))

  const muted = () => context.theme?.text?.muted ?? context.theme?.text?.base
  const normal = () => context.theme?.text?.base
  const highlight = () => context.theme?.background?.raised?.high
  const newest = () => rows().reduce((max, row) => Math.max(max, row.index), 0)
  const [hovered, setHovered] = createSignal("")
  const off = (id: string) => setHovered((current) => (current === id ? "" : current))
  // Bright row follows the last prompt the transcript was jumped to; an id that leaves the list
  // (session switch) falls back to the newest row.
  const [selected, setSelected] = createSignal("")
  const active = createMemo(() => {
    const id = selected()
    return rows().some((row) => row.id === id) ? id : ""
  })
  const bright = (row: PromptRow): boolean =>
    hovered() === row.id || (active().length > 0 ? active() === row.id : row.index === newest())

  // A newer prompt is the current one, so the mark returns to the newest row.
  let seenIndex = 0
  createEffect(() => {
    const max = newest()
    if (max > seenIndex) {
      seenIndex = max
      setSelected("")
    }
  })

  // A drag that selected transcript text must not act on the list either.
  const clicked = (event: any): boolean => {
    if (event?.button !== undefined && event.button !== LEFT_BUTTON) return false
    const selection = context.renderer?.getSelection?.()
    if (selection?.getSelectedText?.()) return false
    // Stops the ancestors from handling the same click.
    event?.stopPropagation?.()
    return true
  }

  return (
    <box flexShrink={0} gap={0}>
      <box
        backgroundColor={hovered() === TITLE_ROW ? highlight() : undefined}
        onMouseOver={() => setHovered(TITLE_ROW)}
        onMouseOut={() => off(TITLE_ROW)}
        onMouseUp={(event: any) => {
          if (clicked(event)) props.open()
        }}
      >
        <text fg={normal()}>
          <b>History</b>
          {hovered() === TITLE_ROW ? " · full list" : ""}
        </text>
      </box>
      <Show when={rows().length > 0} fallback={<text fg={muted()}>no prompts yet</text>}>
        <For each={rows()}>
          {(row, position) => (
            <box flexShrink={0} gap={0}>
              <Show when={breaks()[position()]}>
                <text fg={normal()}>{dayLine(row.day)}</text>
              </Show>
              <box
                backgroundColor={hovered() === row.id ? highlight() : undefined}
                onMouseOver={() => setHovered(row.id)}
                onMouseOut={() => off(row.id)}
                onMouseUp={(event: any) => {
                  if (!clicked(event)) return
                  // Mark only after the jump pins, so a failed jump leaves the previous mark alone.
                  void jumpToPrompt(context, row.id).then((pinned) => {
                    if (pinned) setSelected(row.id)
                  })
                }}
              >
                <text fg={bright(row) ? normal() : muted()}>
                  {` ${String(row.index).padStart(2, " ")} ${row.time}  ${row.text}`}
                </text>
              </box>
            </box>
          )}
        </For>
      </Show>
    </box>
  )
}

function PromptScroller(props: { sessionID: string; rows: number; maxChars: number; newestFirst: boolean }) {
  const context = usePlugin()

  return (
    <scrollbox
      // The title renders inside the scroll region, so reserve its line; date group lines trade
      // against the configured row budget rather than growing the sidebar.
      maxHeight={props.rows + 1}
      verticalScrollbarOptions={{
        backgroundColor: context.theme?.background?.raised?.base,
        foregroundColor: context.theme?.scrollbar?.base,
      }}
      horizontalScrollbarOptions={{ visible: false }}
    >
      <PromptList {...props} open={() => openPanel(context)} />
    </scrollbox>
  )
}

export default Plugin.define({
  id: "prompt-history",
  setup(context: any) {
    const rows = positive(context?.options?.rows, DEFAULT_ROWS)
    const maxChars = positive(context?.options?.maxChars, DEFAULT_MAX_CHARS)
    const newestFirst = context?.options?.order !== "oldest"

    const unregisterSlot = context.ui.slot({
      append: "sidebar.content",
      render: (input: any) => (
        <PromptScroller
          sessionID={input?.sessionID ?? ""}
          rows={rows}
          maxChars={maxChars}
          newestFirst={newestFirst}
        />
      ),
    })

    const unregisterPanel = context.ui.slot({
      append: "session.panel",
      render: (panel: any) => (
        <Show when={panel?.name === PANEL_ID}>
          <PromptPanel panel={panel} newestFirst={newestFirst} />
        </Show>
      ),
    })

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "prompt-history.list",
          title: "Show prompt history",
          group: "Prompts",
          palette: true,
          slash: { name: "prompts" },
          run: () => openPanel(context),
        },
      ],
    }))

    return () => {
      if (typeof unregisterSlot === "function") unregisterSlot()
      if (typeof unregisterPanel === "function") unregisterPanel()
    }
  },
})
