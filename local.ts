// This YellowCode's own session, read and reached the way another session on this machine would: its record in the
// sessions folder and the socket next to it. A message written there runs as a new turn. Neither is part of the mod
// API; they follow src/paths.ts and src/peers in YellowCode and may change with it.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createConnection } from "node:net"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { Image } from "./protocol.ts"

export type Self = {
  session: string
  agent: string
  title: string
  cwd: string
  model: string
  status: "busy" | "idle"
  socket: string
}

function sessionsDir(): string {
  const set = process.env["YELLOWCODE_SESSIONS_DIR"]
  if (set) return set
  const home = process.env["YELLOWCODE_HOME"]
  const root = home && isAbsolute(home) ? home : join(homedir(), ".yellowcode")
  const folder = join(root, "sessions")
  if (Buffer.byteLength(folder) <= 84) return folder
  const key = createHash("sha256").update(root).digest("hex").slice(0, 12)
  return `/tmp/yellowcode-${process.getuid?.() ?? 0}-${key}`
}

// null while the session takes no messages: it has not started, or the user hid it from other sessions.
export function readSelf(): Self | null {
  try {
    const record = JSON.parse(readFileSync(join(sessionsDir(), `${process.pid}.json`), "utf8")) as Record<
      string,
      unknown
    >
    const { session, agent, title, cwd, model, status, hidden, socket } = record
    if (typeof session !== "string" || hidden !== false || typeof socket !== "string") return null
    return {
      session,
      agent: String(agent ?? ""),
      title: String(title ?? ""),
      cwd: String(cwd ?? ""),
      model: String(model ?? ""),
      status: status === "busy" ? "busy" : "idle",
      socket,
    }
  } catch {
    return null
  }
}

export type Injected = "run" | "queued" | "held" | "failed"

// Hands a message to this session as one from another session.
export function inject(
  self: Self,
  from: { id: string; title: string; agent: string },
  text: string,
  images: Image[],
): Promise<Injected> {
  return new Promise((resolve) => {
    let reply = ""
    let done = false
    const finish = (answer: Injected) => {
      if (done) return
      done = true
      connection.destroy()
      resolve(answer)
    }
    const connection = createConnection(self.socket)
    connection.setTimeout(5000, () => finish("failed"))
    connection.on("error", () => finish("failed"))
    connection.on("close", () => finish("failed"))
    connection.on("data", (chunk: Buffer) => {
      reply += chunk.toString("utf8")
      const end = reply.indexOf("\n")
      if (end < 0) return
      try {
        const answer = JSON.parse(reply.slice(0, end)) as { ok?: unknown }
        finish(answer.ok === "run" || answer.ok === "queued" || answer.ok === "held" ? answer.ok : "failed")
      } catch {
        finish("failed")
      }
    })
    connection.write(`${JSON.stringify({ from, to: self.session, broadcast: false, text, images })}\n`)
  })
}
