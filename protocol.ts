// What the mod and the relay say to each other: one JSON object per WebSocket message.

export type Image = { mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp"; base64: string }

// A session as its teammates see it.
export type Peer = {
  id: string
  member: string
  title: string
  agent: string
  model: string
  status: "busy" | "idle"
  folder: string
}
export type Presence = Omit<Peer, "id" | "member">

export type TaskStatus = "todo" | "doing" | "done" | "dropped"
export type Task = {
  id: number
  title: string
  detail: string
  status: TaskStatus
  // The member who added it.
  by: string
  // The member working on it, and the session that took it.
  owner: string
  session: string
  note: string
  updated: number
}

export type TaskOp =
  | { op: "add"; title: string; detail: string }
  | { op: "update"; id: number; status: TaskStatus; note: string }

export type Delivery = "run" | "queued" | "held" | "gone"

export type ToRelay =
  // `id` asks for the id this session had before its connection dropped, so answers still find it.
  | { t: "hello"; key: string; member: string; id?: string }
  // null while the session takes no messages: not started yet, or hidden.
  | { t: "presence"; presence: Presence | null }
  // `to` is a session id, a member's name for all their sessions, or null for everyone.
  | { t: "send"; ref: string; to: string | null; text: string; images: Image[] }
  | { t: "ack"; ref: string; status: Delivery }
  | { t: "task"; ref: string; task: TaskOp }

export type FromRelay =
  | { t: "welcome"; id: string; peers: Peer[]; tasks: Task[] }
  | { t: "denied"; reason: string }
  | { t: "peers"; peers: Peer[] }
  | { t: "tasks"; tasks: Task[] }
  | { t: "message"; ref: string; from: Peer; broadcast: boolean; text: string; images: Image[] }
  | { t: "sent"; ref: string; results: { peer: Peer; status: Delivery }[] }
  | { t: "task-result"; ref: string; error: string | null; task: Task | null }

export const TASK_STATUSES: TaskStatus[] = ["todo", "doing", "done", "dropped"]
export const MEDIA_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const

export function parse(data: unknown): Record<string, unknown> | null {
  if (typeof data !== "string") return null
  try {
    const value: unknown = JSON.parse(data)
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.length <= max ? value : null

export function images(value: unknown): Image[] | null {
  if (!Array.isArray(value)) return null
  const list: Image[] = []
  for (const item of value as unknown[]) {
    if (typeof item !== "object" || item === null) return null
    const { mediaType, base64 } = item as Record<string, unknown>
    if (typeof base64 !== "string" || !MEDIA_TYPES.includes(mediaType as Image["mediaType"])) return null
    list.push({ mediaType: mediaType as Image["mediaType"], base64 })
  }
  return list
}
