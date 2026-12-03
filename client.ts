// The connection to the relay: connects, joins, reconnects, and matches each request with its answer.

import { createSignal } from "solid-js"
import { type FromRelay, type Image, type Peer, type Presence, parse, type Task, type TaskOp } from "./protocol.ts"

export type Incoming = Extract<FromRelay, { t: "message" }>
export type Sent = Extract<FromRelay, { t: "sent" }>["results"]
export type State = "off" | "connecting" | "on" | "denied"

const REQUEST_MS = 15_000
const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000]

export function createClient(log: (text: string, detail?: unknown) => void, onMessage: (message: Incoming) => void) {
  const [state, setState] = createSignal<State>("off")
  const [problem, setProblem] = createSignal("")
  const [selfId, setSelfId] = createSignal("")
  const [peers, setPeers] = createSignal<Peer[]>([])
  const [tasks, setTasks] = createSignal<Task[]>([])
  const waiting = new Map<string, (answer: FromRelay | null) => void>()
  let socket: WebSocket | null = null
  let target: { url: string; key: string; member: string } | null = null
  let retry: ReturnType<typeof setTimeout> | null = null
  let tries = 0
  let presence: Presence | null = null
  // Kept across reconnects, so this session keeps its id.
  let lastId = ""

  const write = (message: object) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
  }

  function drop(): void {
    for (const answer of waiting.values()) answer(null)
    waiting.clear()
    setPeers([])
    setSelfId("")
  }

  function open(): void {
    if (!target) return
    const { url, key, member } = target
    setState("connecting")
    let mine: WebSocket
    try {
      mine = new WebSocket(url)
    } catch (error) {
      log("cannot open the relay address", error)
      setState("denied")
      setProblem("The relay address is not valid.")
      return
    }
    socket = mine
    mine.onopen = () => mine.send(JSON.stringify({ t: "hello", key, member, ...(lastId ? { id: lastId } : {}) }))
    mine.onmessage = (event) => {
      const message = parse(event.data) as FromRelay | null
      if (!message || socket !== mine) return
      try {
        if (message.t === "welcome") {
          tries = 0
          lastId = message.id
          setSelfId(message.id)
          setPeers(message.peers)
          setTasks(message.tasks)
          setState("on")
          setProblem("")
          write({ t: "presence", presence })
        } else if (message.t === "denied") {
          target = null
          setState("denied")
          setProblem(message.reason)
        } else if (message.t === "peers") setPeers(message.peers)
        else if (message.t === "tasks") setTasks(message.tasks)
        else if (message.t === "message") onMessage(message)
        else if (message.t === "sent" || message.t === "task-result") {
          waiting.get(message.ref)?.(message)
          waiting.delete(message.ref)
        }
      } catch (error) {
        log("a relay message failed", error)
      }
    }
    mine.onerror = () => {}
    mine.onclose = () => {
      if (socket !== mine) return
      socket = null
      drop()
      if (!target) return
      setState("connecting")
      const wait = RETRY_MS[Math.min(tries, RETRY_MS.length - 1)] ?? 30_000
      tries += 1
      retry = setTimeout(open, wait)
    }
  }

  function close(): void {
    target = null
    if (retry) clearTimeout(retry)
    retry = null
    const old = socket
    socket = null
    old?.close()
    drop()
    setState("off")
  }

  function request<T extends FromRelay["t"]>(
    message: { t: string; ref: string },
    kind: T,
  ): Promise<Extract<FromRelay, { t: T }> | null> {
    if (state() !== "on") return Promise.resolve(null)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(message.ref)
        resolve(null)
      }, REQUEST_MS)
      waiting.set(message.ref, (answer) => {
        clearTimeout(timer)
        resolve(answer?.t === kind ? (answer as Extract<FromRelay, { t: T }>) : null)
      })
      write(message)
    })
  }

  return {
    state,
    problem,
    selfId,
    peers,
    tasks,
    connect(url: string, key: string, member: string) {
      close()
      lastId = ""
      target = { url, key, member }
      tries = 0
      open()
    },
    close,
    setPresence(next: Presence | null) {
      if (JSON.stringify(next) === JSON.stringify(presence)) return
      presence = next
      write({ t: "presence", presence })
    },
    ack: (ref: string, status: "run" | "queued" | "held") => write({ t: "ack", ref, status }),
    async send(to: string | null, text: string, images: Image[]): Promise<Sent | null> {
      const answer = await request({ t: "send", ref: crypto.randomUUID(), to, text, images } as never, "sent")
      return answer ? answer.results : null
    },
    task: (task: TaskOp) => request({ t: "task", ref: crypto.randomUUID(), task } as never, "task-result"),
  }
}

export type Client = ReturnType<typeof createClient>
