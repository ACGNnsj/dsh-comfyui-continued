/**
 * Live generation progress, fed by ComfyUI's WebSocket. ComfyUI 0.49 emits
 * `progress_state` snapshots ({prompt_id, nodes: {node_id: {value, max,
 * state, display_node_id, node_id}}}) — and only to the submitting client,
 * so one shared socket keyed by CLIENT_ID tracks progress for the prompts
 * this plugin queued. Older servers emit a per-node `progress` event
 * ({value, max, node, prompt_id}) instead; both shapes are accepted, and
 * the node id is a string on new servers (numeric on old ones). Progress is
 * best-effort: a remote server behind an authenticating proxy (or one that
 * never connects) simply shows queue tasks without a progress bar.
 * Reconnects on drop until dispose.
 */

export interface RunProgress {
  value: number
  max: number
  node: string | null
}

const MAX_TRACKED_PROMPTS = 128

export class ProgressTracker {
  private readonly progress = new Map<string, RunProgress>()
  private socket: WebSocket | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private stopped = true
  private generation = 0

  /** Current progress for one prompt, if the server reported any. */
  get(promptId: string): RunProgress | undefined {
    return this.progress.get(promptId)
  }

  /** Start listening on the server's /ws endpoint. Idempotent per url. */
  attach(wsUrl: string): void {
    this.dispose()
    this.stopped = false
    const gen = ++this.generation
    this.connect(wsUrl, gen)
  }

  private record(promptId: string, entry: RunProgress): void {
    if (this.progress.has(promptId)) this.progress.delete(promptId)
    else if (this.progress.size >= MAX_TRACKED_PROMPTS) {
      const oldest = this.progress.keys().next().value
      if (oldest !== undefined) this.progress.delete(oldest)
    }
    this.progress.set(promptId, entry)
  }

  private connect(wsUrl: string, gen: number): void {
    if (this.stopped || gen !== this.generation) return
    let socket: WebSocket
    try {
      socket = new WebSocket(wsUrl)
    } catch {
      this.scheduleRetry(wsUrl, gen)
      return
    }
    this.socket = socket
    socket.addEventListener('message', (event) => {
      if (gen === this.generation) this.onMessage(event.data)
    })
    socket.addEventListener('close', () => {
      if (this.socket === socket) this.socket = null
      if (gen === this.generation) this.scheduleRetry(wsUrl, gen)
    })
    socket.addEventListener('error', () => {
      try {
        socket.close()
      } catch {
        // close already in flight
      }
    })
  }

  private onMessage(data: unknown): void {
    let message: { type?: unknown; data?: Record<string, unknown> } | null = null
    try {
      message = JSON.parse(String(data)) as { type?: unknown; data?: Record<string, unknown> }
    } catch {
      return
    }
    if (!isObject(message?.data)) return
    const promptId = message.data.prompt_id
    if (typeof promptId !== 'string' || promptId === '') return
    if (message.type === 'progress') {
      // Legacy per-node event (pre-0.49 servers): node id was numeric, the
      // new `progress_state` shape carries it as a string.
      const value = message.data.value
      const max = message.data.max
      if (typeof value !== 'number' || typeof max !== 'number') return
      const node = message.data.node
      this.record(promptId, {
        value,
        max,
        node: typeof node === 'string' && node !== '' ? node : typeof node === 'number' ? String(node) : null,
      })
      return
    }
    if (message.type !== 'progress_state') return
    const nodes = message.data.nodes
    if (!isObject(nodes)) return
    // A snapshot of every node's state for the prompt: report the running
    // one (the sampler), falling back to the first node with numbers.
    let best: RunProgress | undefined
    let bestRunning = false
    for (const entry of Object.values(nodes)) {
      if (!isObject(entry)) continue
      const value = entry.value
      const max = entry.max
      if (typeof value !== 'number' || typeof max !== 'number') continue
      const rawNode = entry.display_node_id ?? entry.node_id
      const node = typeof rawNode === 'string' && rawNode !== ''
        ? rawNode
        : typeof rawNode === 'number' ? String(rawNode) : null
      const running = entry.state === 'running'
      if (best === undefined || (running && !bestRunning)) {
        best = { value, max, node }
        bestRunning = running
      }
      if (running) break
    }
    if (best !== undefined) this.record(promptId, best)
  }

  private scheduleRetry(wsUrl: string, gen: number): void {
    if (this.stopped || gen !== this.generation || this.retryTimer !== null) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.connect(wsUrl, gen)
    }, 3_000)
  }

  dispose(): void {
    this.stopped = true
    this.generation += 1
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    if (this.socket !== null) {
      try {
        this.socket.close()
      } catch {
        // already closed
      }
      this.socket = null
    }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
