import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { userInfo } from "node:os"
import { basename, dirname, extname, join, relative, resolve } from "node:path"
import { createMemo, For, Show } from "solid-js"
import { defineMod, type ModToolResult, theme } from "yellowcode/mod"
import { createClient, type Incoming, type Sent } from "./client.ts"
import { inject, readSelf } from "./local.ts"
import type { Image, Peer, Presence, Task, TaskStatus } from "./protocol.ts"
import { TASK_STATUSES } from "./protocol.ts"

const MAX_DIFF_CHARS = 200_000
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MEDIA: Record<string, Image["mediaType"]> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
}

const INSTRUCTIONS =
  "This project is joined to a team relay (the mod-team tools): teammates on other machines run their own agent " +
  "sessions on it. `list` shows their sessions; `send` and `broadcast` deliver a message that runs there as a new " +
  "turn; `tasks`, `task_add` and `task_update` are the team's shared board. Before you start a piece of work, look " +
  "at `tasks` and take it with `task_update` status doing; set it done when it is finished, or dropped with a note " +
  "when the team decides not to do it. The yellowcode-sessions tools reach only sessions on this machine. Answer a " +
  "team message only when it needs an answer."

type Join = { url: string; member: string; key: string }
type Held = Incoming & { approved: boolean }

const error = (text: string): ModToolResult => ({ text, isError: true })
const cut = (text: string, width: number) =>
  Bun.stringWidth(text) <= width ? text : `${Array.from(text).slice(0, Math.max(1, width - 1)).join("")}…`

function gitRoot(cwd: string): string {
  try {
    const run = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stderr: "ignore" })
    return run.exitCode === 0 ? run.stdout.toString().trim() || cwd : cwd
  } catch {
    return cwd
  }
}

// "wss://host#key", as the relay prints it.
function readInvite(invite: string): { url: string; key: string } | null {
  const at = invite.indexOf("#")
  const url = invite.slice(0, at).trim()
  const key = invite.slice(at + 1).trim()
  return at > 0 && /^wss?:\/\/\S+$/.test(url) && key !== "" ? { url, key } : null
}

const peerLine = (peer: Peer) =>
  `${peer.id}  ${peer.member} · ${peer.title || peer.folder} · ${[peer.agent, peer.model].filter(Boolean).join(" ")} · ${peer.folder} · ${peer.status}`

function taskLine(task: Task): string {
  const who = task.status === "todo" ? `added by ${task.by}` : `${task.owner} (${task.session})`
  return [`#${task.id} ${task.title} · ${who}`, task.detail && `   ${task.detail}`, task.note && `   note: ${task.note}`]
    .filter(Boolean)
    .join("\n")
}

function boardText(tasks: Task[], all: boolean): string {
  const of = (status: TaskStatus) => tasks.filter((task) => task.status === status)
  const closed = (status: TaskStatus) => {
    const list = of(status).sort((a, b) => b.updated - a.updated)
    return all ? list : list.slice(0, 15)
  }
  const part = (title: string, list: Task[]) => [`${title}:`, ...(list.length > 0 ? list.map(taskLine) : ["none"]), ""]
  return [
    ...part("Doing", of("doing")),
    ...part("To do", of("todo")),
    ...part(all ? "Done" : "Done (latest)", closed("done")),
    ...part(all ? "Dropped" : "Dropped (latest)", closed("dropped")),
  ]
    .join("\n")
    .trimEnd()
}

function sentText(results: Sent): string {
  return results
    .map(({ peer, status }) => {
      const name = `${peer.id} (${peer.member} · ${peer.title || peer.folder})`
      if (status === "run") return `${name}: delivered, it runs your message now.`
      if (status === "queued") return `${name}: delivered, it runs your message once its current turn ends.`
      if (status === "held") return `${name}: delivered, it waits for its user to approve your message.`
      return `${name}: did not answer; it may have closed.`
    })
    .join("\n")
}

export default defineMod({
  settings: {
    incoming: {
      type: "choice",
      label: "Team messages",
      options: [
        { id: "ask", label: "Ask first" },
        { id: "run", label: "Run" },
      ],
      default: "ask",
      note: "a teammate's message runs in your session with your permissions",
    },
  },
  setup(mod) {
    const root = gitRoot(mod.cwd)
    // The joins sit in a file of their own, read anew each time: several sessions of one project run at once, and
    // mod.storage keeps a copy in memory that another session's write would not reach. Only this user may read it,
    // as it holds the team keys.
    const joinsFile = join(dirname(mod.storage.path), `${mod.id}-joins.json`)
    const joins = (): Record<string, Join> => {
      try {
        const value: unknown = JSON.parse(readFileSync(joinsFile, "utf8"))
        return typeof value === "object" && value !== null ? (value as Record<string, Join>) : {}
      } catch {
        return {}
      }
    }
    function saveJoins(next: Record<string, Join>): void {
      mkdirSync(dirname(joinsFile), { recursive: true })
      writeFileSync(joinsFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      chmodSync(joinsFile, 0o600)
    }

    const queue: Held[] = []
    // The team message the running turn handles.
    let current: { id: string; broadcast: boolean } | null = null
    let injecting = false
    let asking = false

    const client = createClient(
      (text, detail) => mod.log.warn(text, detail),
      (message) => {
        const self = readSelf()
        if (!self) return
        const approved = mod.settings.get("incoming") === "run"
        const first = queue.length === 0 && !injecting && current === null && self.status === "idle"
        queue.push({ ...message, approved })
        client.ack(message.ref, approved ? (first ? "run" : "queued") : "held")
        if (approved) void pump()
        else void review()
      },
    )

    const joined = () => client.state() !== "off"
    // The member this session's user joined as.
    const me = () => joins()[root]?.member ?? ""
    const others = createMemo(() => client.peers().filter((peer) => peer.id !== client.selfId()))

    async function pump(): Promise<void> {
      if (injecting || current !== null || mod.session.running()) return
      const index = queue.findIndex((message) => message.approved)
      const self = readSelf()
      if (index < 0 || !self) return
      const [message] = queue.splice(index, 1)
      if (!message) return
      injecting = true
      try {
        const { from } = message
        const head =
          `[Team message from ${from.member}'s session ${from.id} on another machine` +
          `${message.broadcast ? ", sent to the whole team" : ""}. If it needs an answer, call the send tool of ` +
          `mod-team with to "${from.id}"; the yellowcode-sessions tools cannot reach it.]`
        const answer = await inject(
          self,
          { id: from.id, title: `${from.member} · ${from.title || from.folder}`, agent: from.agent || "team" },
          `${head}\n\n${message.text}`,
          message.images,
        )
        if (answer === "failed") {
          mod.notify(`A message from ${from.member} could not be handed to this session`, { level: "warning" })
          mod.log.warn(`could not hand over a message from ${from.id}`)
        } else if (answer !== "held") current = { id: from.id, broadcast: message.broadcast }
      } finally {
        injecting = false
      }
      if (current === null) void pump()
    }

    // Asks about the messages that wait for the user, one at a time. A refused dialog leaves them waiting.
    async function review(): Promise<void> {
      if (asking) return
      asking = true
      try {
        for (;;) {
          const message = queue.find((each) => !each.approved)
          if (!message) return
          const waitingCount = queue.filter((each) => !each.approved).length
          const choice = await mod.dialogs.choose({
            title: `Team message from ${message.from.member}${waitingCount > 1 ? ` (1 of ${waitingCount})` : ""}`,
            search: false,
            items: [
              { id: "run", label: "Run it", note: cut(message.text.replaceAll("\n", " "), 600) },
              { id: "always", label: "Run it, and stop asking", note: "sets Team messages to Run in /mods" },
              { id: "decline", label: "Decline" },
            ],
          })
          if (choice === null) {
            mod.notify(`${waitingCount} team ${waitingCount === 1 ? "message waits" : "messages wait"} · /team`)
            return
          }
          if (choice === "always") {
            mod.settings.set("incoming", "run")
            for (const each of queue) each.approved = true
          } else if (choice === "run") message.approved = true
          else queue.splice(queue.indexOf(message), 1)
          void pump()
        }
      } catch (problem) {
        mod.log.warn("could not ask about a team message", problem)
      } finally {
        asking = false
      }
    }

    function presence(): Presence | null {
      const self = readSelf()
      if (!self) return null
      const inside = relative(root, self.cwd)
      return {
        title: self.title,
        agent: self.agent,
        model: self.model,
        status: self.status,
        folder: inside && !inside.startsWith("..") ? join(basename(root), inside) : basename(self.cwd),
      }
    }

    function connect(): boolean {
      const saved = joins()[root]
      if (!saved) return false
      client.connect(saved.url, saved.key, saved.member)
      return true
    }

    const beat = setInterval(() => {
      try {
        // Another session of this project may have joined or left since this one started.
        const saved = joins()[root]
        if (saved && client.state() === "off") {
          connect()
          addTools()
        } else if (!saved && joined()) client.close()
        if (joined()) client.setPresence(presence())
      } catch (problem) {
        mod.log.warn("could not read this session's record", problem)
      }
    }, 2000)
    // Not in setup itself: it must stay light, and the window is not drawn yet.
    const start = setTimeout(() => {
      try {
        connect()
      } catch (problem) {
        mod.log.warn("could not connect to the relay", problem)
      }
    }, 300)
    mod.onDispose(() => {
      clearInterval(beat)
      clearTimeout(start)
      client.close()
    })

    mod.events.on("turn-end", () => {
      current = null
      void pump()
      if (queue.some((message) => !message.approved)) void review()
    })

    if (joins()[root]) mod.instructions.add(INSTRUCTIONS)

    async function joinTeam(args: string): Promise<void> {
      const invite = args || (await mod.dialogs.input({ title: "Team invite", placeholder: "wss://relay.example.com#key" }))
      if (!invite) return
      const parsed = readInvite(invite)
      if (!parsed) return mod.notify("An invite looks like wss://relay.example.com#key", { level: "warning" })
      const before = joins()[root]?.member ?? userInfo().username
      const member = (await mod.dialogs.input({ title: "Your name on the team", initial: before }))?.trim()
      if (!member) return
      const first = joins()[root] === undefined
      saveJoins({ ...joins(), [root]: { url: parsed.url, member, key: parsed.key } })
      connect()
      addTools()
      if (first) mod.instructions.add(INSTRUCTIONS)
      mod.notify(first ? "Joined. Your agent learns the team tools in its next session." : "Joined")
    }

    function leave(): void {
      const { [root]: _gone, ...rest } = joins()
      saveJoins(rest)
      client.close()
      queue.length = 0
      mod.notify("Left the team for this project")
    }

    mod.commands.add({
      name: "team",
      description: "Join or leave a team relay for this project, or see the messages that wait",
      argumentHint: "[join <invite>|leave]",
      async run(args) {
        // A failure here must not turn the mod off: the connection and the board would go with it.
        try {
          const [verb = "", rest = ""] = args.split(/\s+/, 2)
          if (verb === "join") await joinTeam(rest)
          else if (verb === "leave") leave()
          else if (queue.some((message) => !message.approved)) await review()
          else if (client.state() === "on")
            mod.notify(`Connected as ${client.selfId()} · ${others().length} other sessions`)
          else if (client.state() === "denied") mod.notify(client.problem(), { level: "error" })
          else if (client.state() === "connecting") mod.notify("Connecting to the relay…")
          else mod.notify("Not joined for this project · /team join")
        } catch (problem) {
          mod.log.error("the team command failed", problem)
          mod.notify("That did not work; see the log", { level: "error" })
        }
      },
    })

    const ATTACHMENTS = {
      files: {
        type: "array",
        items: { type: "string" },
        description: "Paths of files or folders the other session should look at. They are sent relative to the repository root.",
      },
      images: { type: "array", items: { type: "string" }, description: "Paths of PNG, JPEG, GIF or WebP images, up to 4." },
      diff: { type: "boolean", description: "Attach this project's current `git diff HEAD`." },
    }

    async function body(input: Record<string, unknown>): Promise<{ text: string; images: Image[] } | string> {
      const message = input["message"]
      if (typeof message !== "string" || message.trim() === "") return "message must be a non-empty string."
      const strings = (value: unknown) => (Array.isArray(value) ? value.filter((each) => typeof each === "string") : [])
      const parts = [message]
      const files = strings(input["files"]).map((path) => resolve(mod.cwd, path))
      const missing = files.find((path) => !existsSync(path))
      if (missing) return `There is no file or folder at ${missing}.`
      const outside = files.find((path) => relative(root, path).startsWith(".."))
      if (outside) return `${outside} is outside the repository, so a teammate does not have it.`
      if (files.length > 0)
        parts.push(["Files, relative to the repository root:", ...files.map((path) => `- ${relative(root, path) || "."}`)].join("\n"))
      if (input["diff"] === true) {
        const run = Bun.spawn(["git", "diff", "HEAD", "--no-color", "--no-ext-diff"], { cwd: mod.cwd, stderr: "ignore" })
        const diff = (await new Response(run.stdout).text()).trimEnd()
        if ((await run.exited) !== 0 || diff === "") return "There is no git diff to attach."
        if (diff.length > MAX_DIFF_CHARS) return "The git diff is too large to attach."
        parts.push(`Diff of the sender's working tree:\n\`\`\`diff\n${diff}\n\`\`\``)
      }
      const images: Image[] = []
      for (const path of strings(input["images"]).slice(0, 4)) {
        const full = resolve(mod.cwd, path)
        const mediaType = MEDIA[extname(full).toLowerCase()]
        if (!mediaType || !existsSync(full)) return `${full} is not a PNG, JPEG, GIF or WebP image.`
        if (statSync(full).size > MAX_IMAGE_BYTES) return `${full} is larger than 5 MB.`
        images.push({ mediaType, base64: readFileSync(full).toString("base64") })
      }
      return { text: parts.join("\n\n"), images }
    }

    const offline = () =>
      client.state() === "on" ? null : error("This project is not connected to a team relay. The user joins with /team join.")
    const noSession = () => (readSelf() ? null : error("This session has not started yet, or is hidden from other sessions."))

    // Only a joined project gets the tools: elsewhere they would only fill the agent's context.
    let toolsAdded = false
    function addTools(): void {
      if (toolsAdded) return
      toolsAdded = true
      mod.tools.add({
        name: "list",
        description:
          "List the sessions of teammates on other machines that are connected to this project's team relay: id, " +
          "member, title, agent, model, folder and whether each is busy or idle. Use it before `send`.",
        inputSchema: { type: "object", additionalProperties: false, properties: {} },
        annotations: { readOnlyHint: true, title: "List team sessions" },
        run() {
          const stop = offline()
          if (stop) return stop
          const list = others()
          return [`This session: ${client.selfId()}, of member ${me()}`, "", "Team:", ...(list.length > 0 ? list.map(peerLine) : ["none"])].join("\n")
        },
      })

      mod.tools.add({
        name: "send",
        description:
          "Send a message to a teammate's session on another machine. It runs there as a new turn (after the current " +
          "one if that session is busy). You do not wait: any reply arrives later as a message. Write the message so " +
          "it stands alone; the other session has none of your context and its own copy of the repository.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["to", "message"],
          properties: {
            to: { type: "string", description: "A session id from `list`, or a member's name for all of their sessions." },
            message: { type: "string" },
            ...ATTACHMENTS,
          },
        },
        annotations: { title: "Message a team session" },
        async run(input) {
          const stop = offline() ?? noSession()
          if (stop) return stop
          const to = input["to"]
          if (typeof to !== "string" || to === "") return error("to must be a session id or a member's name.")
          if (current?.broadcast && to !== current.id)
            return error(`This turn handles a team broadcast from ${current.id}; it may only write back to ${current.id}.`)
          const content = await body(input)
          if (typeof content === "string") return error(content)
          const results = await client.send(to, content.text, content.images)
          if (results === null) return error("The relay did not answer; you may try again.")
          if (results.length === 0) return error(`${to} is not connected. Call list for the sessions that are.`)
          return { text: sentText(results), isError: results.every((result) => result.status === "gone") }
        },
      })

      mod.tools.add({
        name: "broadcast",
        description:
          "Send one message to every teammate's session on this project's team relay, for news they all need (a " +
          "changed API, a decision, a shared file moved). Each runs it as a new turn and may only reply to you. It " +
          "interrupts everyone, so do not use it for task status: the board already shows that.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["message"],
          properties: { message: { type: "string" }, ...ATTACHMENTS },
        },
        annotations: { title: "Message every team session" },
        async run(input) {
          const stop = offline() ?? noSession()
          if (stop) return stop
          if (current?.broadcast)
            return error(`This turn handles a team broadcast from ${current.id}; it may only write back to ${current.id}.`)
          const content = await body(input)
          if (typeof content === "string") return error(content)
          const results = await client.send(null, content.text, content.images)
          if (results === null) return error("The relay did not answer; you may try again.")
          if (results.length === 0) return error("No other team sessions are connected.")
          return { text: sentText(results), isError: results.every((result) => result.status === "gone") }
        },
      })

      mod.tools.add({
        name: "tasks",
        description:
          "Read the team's shared board: what is being done and by whom, what is still to do, what is done, and what " +
          "the team dropped and why.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: { all: { type: "boolean", description: "Every done and dropped task, not only the latest 15." } },
        },
        annotations: { readOnlyHint: true, title: "Read the team board" },
        run(input) {
          return offline() ?? `Your user is ${me()} on this board.\n\n${boardText(client.tasks(), input["all"] === true)}`
        },
      })

      mod.tools.add({
        name: "task_add",
        description: "Add a task to the team's shared board as to do. Take it with task_update when you start on it.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["title"],
          properties: {
            title: { type: "string", description: "One line, up to 200 characters." },
            detail: { type: "string", description: "What done means, files involved, anything a teammate needs." },
          },
        },
        annotations: { title: "Add a team task" },
        async run(input) {
          const stop = offline()
          if (stop) return stop
          const answer = await client.task({ op: "add", title: String(input["title"] ?? ""), detail: String(input["detail"] ?? "") })
          if (!answer) return error("The relay did not answer; you may try again.")
          return answer.error !== null || !answer.task ? error(answer.error ?? "Failed.") : `Added:\n${taskLine(answer.task)}`
        },
      })

      mod.tools.add({
        name: "task_update",
        description:
          "Change a task on the team's shared board: doing takes it for this session's user (refused when a teammate " +
          "has it), done finishes it, dropped records that the team will not do it, todo gives it back.",
        inputSchema: {
          type: "object",
          additionalProperties: false,
          required: ["id", "status"],
          properties: {
            id: { type: "integer", description: "The task's number from `tasks`." },
            status: { type: "string", enum: TASK_STATUSES },
            note: { type: "string", description: "What was done, or why it was dropped." },
          },
        },
        annotations: { title: "Update a team task" },
        async run(input) {
          const stop = offline()
          if (stop) return stop
          const status = input["status"] as TaskStatus
          if (typeof input["id"] !== "number" || !TASK_STATUSES.includes(status))
            return error("id is a task number and status one of todo, doing, done, dropped.")
          const answer = await client.task({ op: "update", id: input["id"], status, note: String(input["note"] ?? "") })
          if (!answer) return error("The relay did not answer; you may try again.")
          return answer.error !== null || !answer.task ? error(answer.error ?? "Failed.") : `Updated:\n${taskLine(answer.task)}`
        },
      })
    }
    if (joins()[root]) addTools()

    const open = (status: TaskStatus) => client.tasks().filter((task) => task.status === status)

    mod.sidebar.add({
      id: "team",
      title: "Team",
      order: 15,
      visible: joined,
      right: () => (client.state() === "on" ? `${others().length + 1} online` : ""),
      view: (props) => (
        <box flexDirection="column">
          <Show when={client.state() !== "on"}>
            <text fg={client.state() === "denied" ? theme.error : theme.muted}>
              {client.state() === "denied" ? cut(client.problem(), props.width) : "connecting…"}
            </text>
          </Show>
          <Show when={client.state() === "on"}>
            <text fg={theme.muted}>{cut(`you: ${client.selfId()}`, props.width)}</text>
            <For each={others()}>
              {(peer) => (
                <text fg={peer.status === "busy" ? theme.accent : theme.text}>
                  {cut(`${peer.status === "busy" ? "●" : "○"} ${peer.member} · ${peer.title || peer.folder}`, props.width)}
                </text>
              )}
            </For>
            <Show when={open("doing").length > 0}>
              <text fg={theme.muted}>Doing</text>
              <For each={open("doing")}>
                {(task) => <text fg={theme.text}>{cut(`#${task.id} ${task.title} · ${task.owner}`, props.width)}</text>}
              </For>
            </Show>
            <Show when={open("todo").length > 0}>
              <text fg={theme.muted}>To do</text>
              <For each={open("todo").slice(0, 8)}>
                {(task) => <text fg={theme.text}>{cut(`#${task.id} ${task.title}`, props.width)}</text>}
              </For>
              <Show when={open("todo").length > 8}>
                <text fg={theme.muted}>{`+${open("todo").length - 8} more`}</text>
              </Show>
            </Show>
            <Show when={open("done").length + open("dropped").length > 0}>
              <text fg={theme.muted}>{`${open("done").length} done · ${open("dropped").length} dropped`}</text>
            </Show>
          </Show>
        </box>
      ),
    })
  },
})
