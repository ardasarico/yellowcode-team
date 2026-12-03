// The team relay: `bun relay.ts`. Every teammate's YellowCode connects out to it; it keeps who is connected, passes
// messages between sessions and holds the task board. Put it behind a TLS proxy so the invite starts with wss://.
//
//   PORT       port to listen on, 8787 by default
//   TEAM_KEY   the key teammates join with; one is made and printed when it is not set
//   TEAM_BOARD file the task board is kept in, ./team-board.json by default
//   TEAM_WEBHOOK a Discord webhook that gets a line for everything that happens: who joins and leaves, every message
//              (text only, images as a count) and every change to the board. Nothing is posted when it is not set.

import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import type { ServerWebSocket } from "bun"
import {
  type Delivery,
  type FromRelay,
  images,
  type Peer,
  type Presence,
  parse,
  TASK_STATUSES,
  type Task,
  type TaskStatus,
  text,
} from "./protocol.ts"

const PORT = Number(process.env["PORT"] ?? 8787)
const BOARD = process.env["TEAM_BOARD"] ?? "team-board.json"
const MAX_TEXT = 400_000
const MAX_TASKS = 500
const HELLO_MS = 5000
const ACK_MS = 5000

const WEBHOOK = process.env["TEAM_WEBHOOK"] ?? ""
const MAX_POST = 1900
const MAX_WAITING = 500

const givenKey = process.env["TEAM_KEY"]
const key = givenKey || randomBytes(18).toString("base64url")

type Conn = { id: string; member: string; presence: Presence | null }
type Socket = ServerWebSocket<{ conn: Conn | null; timer: ReturnType<typeof setTimeout> | null }>

const sockets = new Map<string, Socket>()
const pending = new Map<
  string,
  { from: Socket; ref: string; waiting: Map<string, Peer>; results: { peer: Peer; status: Delivery }[]; timer: Timer }
>()

function loadTasks(): Task[] {
  try {
    const value: unknown = JSON.parse(readFileSync(BOARD, "utf8"))
    return Array.isArray(value) ? (value as Task[]) : []
  } catch {
    return []
  }
}

let tasks = loadTasks()

function saveTasks(): void {
  try {
    writeFileSync(`${BOARD}.tmp`, `${JSON.stringify(tasks, null, 2)}\n`)
    renameSync(`${BOARD}.tmp`, BOARD)
  } catch (error) {
    console.error("cannot save the board", error)
  }
}

const waitingLines: string[] = []
let posting = false
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// One post holds as many lines as fit, and posts go out one after another, under Discord's rate limit.
async function post(): Promise<void> {
  if (posting) return
  posting = true
  try {
    while (waitingLines.length > 0) {
      let body = waitingLines.shift() ?? ""
      while (waitingLines[0] !== undefined && body.length + waitingLines[0].length + 1 <= MAX_POST)
        body += `\n${waitingLines.shift()}`
      // oxlint-disable-next-line no-await-in-loop
      const answer = await fetch(WEBHOOK, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: body, allowed_mentions: { parse: [] } }),
      })
      if (answer.status === 429) {
        const wait = Number(((await answer.json().catch(() => ({}))) as { retry_after?: number }).retry_after ?? 2)
        waitingLines.unshift(body)
        await pause(wait * 1000 + 200)
      } else {
        if (!answer.ok) console.error(`the webhook answered ${answer.status}`)
        await pause(700)
      }
    }
  } catch (error) {
    console.error("the webhook could not be reached", error instanceof Error ? error.message : "")
  } finally {
    posting = false
  }
}

function record(line: string): void {
  if (!WEBHOOK || waitingLines.length >= MAX_WAITING) return
  waitingLines.push(line.length > MAX_POST ? `${line.slice(0, MAX_POST - 1)}…` : line)
  void post()
}

const sameKey = (given: string) => {
  const a = Buffer.from(given)
  const b = Buffer.from(key)
  return a.length === b.length && timingSafeEqual(a, b)
}

const tell = (socket: Socket, message: FromRelay): void => void socket.send(JSON.stringify(message))

const peerOf = (conn: Conn): Peer | null =>
  conn.presence ? { id: conn.id, member: conn.member, ...conn.presence } : null

const peers = (): Peer[] =>
  [...sockets.values()].flatMap((socket) => {
    const peer = socket.data.conn && peerOf(socket.data.conn)
    return peer ? [peer] : []
  })

function toAll(message: FromRelay): void {
  for (const socket of sockets.values()) tell(socket, message)
}

function presenceOf(value: unknown): Presence | null {
  if (typeof value !== "object" || value === null) return null
  const { title, agent, model, status, folder } = value as Record<string, unknown>
  const fields = [text(title, 200), text(agent, 40), text(model, 120), text(folder, 200)]
  if (fields.includes(null) || (status !== "busy" && status !== "idle")) return null
  const [t, a, m, f] = fields as string[]
  return { title: t ?? "", agent: a ?? "", model: m ?? "", status, folder: f ?? "" }
}

function hello(socket: Socket, message: Record<string, unknown>): void {
  const member = text(message["member"], 24)?.trim() ?? ""
  if (typeof message["key"] !== "string" || !sameKey(message["key"])) {
    tell(socket, { t: "denied", reason: "The key is wrong." })
    return socket.close()
  }
  if (!/^[\p{L}\p{N}_-]{1,24}$/u.test(member)) {
    tell(socket, { t: "denied", reason: "A name is 1 to 24 letters, digits, - or _." })
    return socket.close()
  }
  const wanted = message["id"]
  const again = typeof wanted === "string" && /^-[0-9a-f]{4}$/.test(wanted.slice(member.length)) && wanted.startsWith(member)
  let id = again && !sockets.has(wanted) ? wanted : ""
  while (id === "" || sockets.has(id)) id = `${member}-${randomBytes(2).toString("hex")}`
  if (socket.data.timer) clearTimeout(socket.data.timer)
  socket.data.conn = { id, member, presence: null }
  sockets.set(id, socket)
  tell(socket, { t: "welcome", id, peers: peers(), tasks })
  console.log(`${id} joined`)
  record(`\`${id}\` joined`)
}

function finish(relayRef: string): void {
  const send = pending.get(relayRef)
  if (!send) return
  pending.delete(relayRef)
  clearTimeout(send.timer)
  for (const peer of send.waiting.values()) send.results.push({ peer, status: "gone" })
  tell(send.from, { t: "sent", ref: send.ref, results: send.results })
}

function send(socket: Socket, conn: Conn, message: Record<string, unknown>): void {
  const ref = text(message["ref"], 80)
  const body = text(message["text"], MAX_TEXT)
  const pictures = images(message["images"])
  const to = message["to"]
  const from = peerOf(conn)
  if (ref === null || body === null || pictures === null || (to !== null && typeof to !== "string")) return
  if (!from) return tell(socket, { t: "sent", ref, results: [] })
  const targets = [...sockets.values()].filter((other) => {
    const them = other.data.conn
    if (!them?.presence || them.id === conn.id) return false
    return to === null || them.id === to || them.member === to
  })
  if (targets.length === 0) {
    record(`**${conn.id} → ${to ?? "everyone"}** (nobody connected)\n${body}`)
    return tell(socket, { t: "sent", ref, results: [] })
  }
  const relayRef = crypto.randomUUID()
  const waiting = new Map<string, Peer>()
  const reached = targets.flatMap((target) => (target.data.conn ? [target.data.conn.id] : [])).join(", ")
  const extra = pictures.length > 0 ? ` [${pictures.length} ${pictures.length === 1 ? "image" : "images"}]` : ""
  record(`**${conn.id} → ${to === null ? `everyone (${reached})` : reached}**${extra}\n${body}`)
  for (const target of targets) {
    const peer = target.data.conn && peerOf(target.data.conn)
    if (!peer) continue
    waiting.set(peer.id, peer)
    tell(target, { t: "message", ref: relayRef, from, broadcast: to === null, text: body, images: pictures })
  }
  pending.set(relayRef, {
    from: socket,
    ref,
    waiting,
    results: [],
    timer: setTimeout(() => finish(relayRef), ACK_MS),
  })
}

function ack(conn: Conn, message: Record<string, unknown>): void {
  const sendOf = typeof message["ref"] === "string" ? pending.get(message["ref"]) : undefined
  const peer = sendOf?.waiting.get(conn.id)
  const status = message["status"]
  if (!sendOf || !peer || typeof message["ref"] !== "string") return
  if (status !== "run" && status !== "queued" && status !== "held") return
  sendOf.waiting.delete(conn.id)
  sendOf.results.push({ peer, status })
  if (sendOf.waiting.size === 0) finish(message["ref"])
}

function changeTask(conn: Conn, input: unknown): { error: string } | { task: Task } {
  if (typeof input !== "object" || input === null) return { error: "Invalid task." }
  const { op, title, detail, id, status, note } = input as Record<string, unknown>
  const now = Date.now()
  if (op === "add") {
    const name = text(title, 200)?.trim()
    if (!name) return { error: "A task needs a title of up to 200 characters." }
    if (tasks.length >= MAX_TASKS) return { error: "The board is full." }
    const task: Task = {
      id: tasks.reduce((most, each) => Math.max(most, each.id), 0) + 1,
      title: name,
      detail: text(detail, 4000) ?? "",
      status: "todo",
      by: conn.member,
      owner: "",
      session: "",
      note: "",
      updated: now,
    }
    tasks = [...tasks, task]
    return { task }
  }
  if (op !== "update") return { error: "Unknown task operation." }
  const task = tasks.find((each) => each.id === id)
  if (!task) return { error: `There is no task ${String(id)}.` }
  if (!TASK_STATUSES.includes(status as TaskStatus)) return { error: "status is todo, doing, done or dropped." }
  if (status === "doing" && task.status === "doing" && task.owner !== conn.member)
    return { error: `Task ${task.id} is already taken by ${task.owner} (${task.session}). Ask them, or pick another.` }
  const next: Task = {
    ...task,
    status: status as TaskStatus,
    note: text(note, 2000) || task.note,
    owner: status === "todo" ? "" : conn.member,
    session: status === "todo" ? "" : conn.id,
    updated: now,
  }
  tasks = tasks.map((each) => (each.id === next.id ? next : each))
  return { task: next }
}

function task(socket: Socket, conn: Conn, message: Record<string, unknown>): void {
  const ref = text(message["ref"], 80)
  if (ref === null) return
  const result = changeTask(conn, message["task"])
  if ("error" in result) return tell(socket, { t: "task-result", ref, error: result.error, task: null })
  saveTasks()
  const { task: changed } = result
  const did = { todo: "gave back", doing: "took", done: "finished", dropped: "dropped" }[changed.status]
  const added = (message["task"] as { op?: unknown }).op === "add"
  record(
    `\`${conn.id}\` ${added ? "added" : did} task #${changed.id} "${changed.title}"` +
      `${!added && changed.note ? `: ${changed.note}` : ""}${added && changed.detail ? `: ${changed.detail}` : ""}`,
  )
  tell(socket, { t: "task-result", ref, error: null, task: result.task })
  toAll({ t: "tasks", tasks })
}

Bun.serve<{ conn: Conn | null; timer: ReturnType<typeof setTimeout> | null }>({
  port: PORT,
  fetch(request, server) {
    if (server.upgrade(request, { data: { conn: null, timer: null } })) return undefined
    return new Response("YellowCode team relay\n")
  },
  websocket: {
    maxPayloadLength: 48 * 1024 * 1024,
    open(socket) {
      socket.data.timer = setTimeout(() => socket.close(), HELLO_MS)
    },
    message(socket, data) {
      const message = parse(data)
      if (!message) return
      const conn = socket.data.conn
      if (!conn) {
        if (message["t"] === "hello") hello(socket, message)
        return
      }
      if (message["t"] === "presence") {
        conn.presence = message["presence"] === null ? null : presenceOf(message["presence"])
        toAll({ t: "peers", peers: peers() })
      } else if (message["t"] === "send") send(socket, conn, message)
      else if (message["t"] === "ack") ack(conn, message)
      else if (message["t"] === "task") task(socket, conn, message)
    },
    close(socket) {
      if (socket.data.timer) clearTimeout(socket.data.timer)
      const conn = socket.data.conn
      if (!conn) return
      sockets.delete(conn.id)
      console.log(`${conn.id} left`)
      record(`\`${conn.id}\` left`)
      toAll({ t: "peers", peers: peers() })
    },
  },
})

console.log(`YellowCode team relay on port ${PORT}, board in ${BOARD}`)
if (WEBHOOK) console.log("Posting what happens to the webhook")
if (!givenKey) console.log(`Team key (set TEAM_KEY to keep it across restarts): ${key}`)
console.log("Invite for /team join: wss://<this server's address>#<team key>")
