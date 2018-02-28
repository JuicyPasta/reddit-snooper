import {randomBytes} from "node:crypto"
import {link, mkdir, readFile, rename, rm, stat, writeFile} from "node:fs/promises"
import {hostname} from "node:os"
import {join} from "node:path"
import {setTimeout as sleep} from "node:timers/promises"

// one rate limit for every process on the machine that reads the archive. a few agents and mcp servers each
// keeping to 30 a minute on their own add up to a lot more than 30. so they share a small state file in the
// config folder: when the next call may go, and until when everyone backs off because the archive said slow down.
// each call takes the lock, books the next free slot, lets go, then waits for its slot, so nobody holds the lock
// while waiting. a lock left by a process that died (or hung) gets cleared, so one crash can't stop everyone

export interface SharedLimiterOptions {
    /** the folder the state and lock files go in (the cli and the mcp server use their config folder) */
    dir: string
    requestsPerMinute: number
    /** the files are <name>-limit.json and <name>-limit.lock, default "archive" */
    name?: string
    /** a lock older than this is from a process that crashed or hung, default 10s (holding it takes milliseconds) */
    staleMs?: number
}

interface State {
    /** when the next call may go, ms */
    next: number
    /** nobody sends anything before this, ms */
    blockedUntil: number
}

interface LockInfo {
    token?: string
    pid?: number
    host?: string
}

const MAX_AHEAD_MS = 10 * 60_000 // a slot further out than this is from a clock change or a broken file
const MAX_BLOCK_MS = 2 * 60_000 // and so is a longer backoff (the longest is a minute)

// someone held the lock for ages without looking dead: skip sharing for this one call
class LockBusy extends Error {}

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === "EPERM" // there, just not ours
    }
}

export class SharedLimiter {
    readonly statePath: string
    readonly lockPath: string
    readonly msBetweenRequests: number
    readonly #dir: string
    readonly #staleMs: number
    #working = true

    constructor(options: SharedLimiterOptions) {
        const name = options.name ?? "archive"
        this.#dir = options.dir
        this.statePath = join(options.dir, `${name}-limit.json`)
        this.lockPath = join(options.dir, `${name}-limit.lock`)
        this.msBetweenRequests = 60_000 / options.requestsPerMinute
        this.#staleMs = options.staleMs ?? 10_000
    }

    /** false once the folder turned out not to be writable: then each process only spaces its own calls */
    get working(): boolean {
        return this.#working
    }

    /** resolves when it's this call's turn, counting every process that uses the folder */
    async take(signal?: AbortSignal): Promise<void> {
        for (;;) {
            signal?.throwIfAborted()
            const slot = await this.#update((state) => {
                const at = Math.max(Date.now(), state.next, state.blockedUntil)
                state.next = at + this.msBetweenRequests
                return at
            })
            if (slot === null) return
            const wait = slot - Date.now()
            if (wait > 0) await sleep(wait, undefined, {signal})
            // someone may have been told to slow down while this one waited: then book again, after that
            if ((await this.#read()).blockedUntil <= Date.now()) return
        }
    }

    /** nobody (in any process) sends anything for ms */
    async backoff(ms: number): Promise<void> {
        await this.#update((state) => {
            state.blockedUntil = Math.max(state.blockedUntil, Date.now() + ms)
        })
    }

    async #read(): Promise<State> {
        let state: State
        try {
            const raw = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<State>
            state = {next: Number(raw.next) || 0, blockedUntil: Number(raw.blockedUntil) || 0}
        } catch {
            state = {next: 0, blockedUntil: 0} // not there yet
        }
        const now = Date.now()
        if (state.next > now + MAX_AHEAD_MS) state.next = now
        if (state.blockedUntil > now + MAX_BLOCK_MS) state.blockedUntil = 0
        return state
    }

    // read, change and write the state under the lock. null when the folder can't be used
    async #update<T>(change: (state: State) => T): Promise<T | null> {
        if (!this.#working) return null
        try {
            const token = await this.#lock()
            try {
                const state = await this.#read()
                const result = change(state)
                // a whole new file renamed over the old one, so a reader never sees half of it
                const temp = `${this.statePath}.${process.pid}.${randomBytes(4).toString("hex")}`
                await writeFile(temp, JSON.stringify(state) + "\n", {mode: 0o600})
                await rename(temp, this.statePath)
                return result
            } finally {
                await this.#unlock(token)
            }
        } catch (err) {
            // a read only or missing config folder: carry on, spaced per process like before
            if (!(err instanceof LockBusy)) this.#working = false
            return null
        }
    }

    async #lock(): Promise<string> {
        const token = `${process.pid}@${hostname()}:${randomBytes(6).toString("hex")}`
        const info = JSON.stringify({token, pid: process.pid, host: hostname(), at: new Date().toISOString()})
        const giveUp = Date.now() + this.#staleMs * 3
        for (;;) {
            try {
                await writeFile(this.lockPath, info, {flag: "wx", mode: 0o600})
                return token
            } catch (err) {
                const code = (err as NodeJS.ErrnoException).code
                if (code === "ENOENT") {
                    await mkdir(this.#dir, {recursive: true, mode: 0o700})
                    continue
                }
                if (code !== "EEXIST") throw err
            }
            if (await this.#clearStale()) continue
            if (Date.now() > giveUp) throw new LockBusy(`couldn't get ${this.lockPath}`)
            await sleep(5 + Math.random() * 20)
        }
    }

    async #unlock(token: string): Promise<void> {
        // only if it's still ours: one slow enough to be cleared as stale belongs to someone else by now
        try {
            const info = JSON.parse(await readFile(this.lockPath, "utf8")) as LockInfo
            if (info.token === token) await rm(this.lockPath, {force: true})
        } catch {
            // already gone
        }
    }

    // a lock whose process is gone, or older than staleMs: move it aside, and make sure what got moved is that
    // same lock and not a new one somebody took in between (if it is, put it back). true means try again now
    async #clearStale(): Promise<boolean> {
        let info: LockInfo = {}
        let age: number
        try {
            const [text, stats] = await Promise.all([readFile(this.lockPath, "utf8"), stat(this.lockPath)])
            age = Date.now() - stats.mtimeMs
            try {
                info = JSON.parse(text) as LockInfo
            } catch {
                // empty: just created, not written yet
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return true
            throw err
        }
        const dead = info.host === hostname() && typeof info.pid === "number" && !alive(info.pid)
        if (!dead && age < this.#staleMs) return false

        const aside = `${this.lockPath}.${process.pid}.${randomBytes(4).toString("hex")}`
        try {
            await rename(this.lockPath, aside)
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return true
            throw err
        }
        try {
            let moved: LockInfo = {}
            try {
                moved = JSON.parse(await readFile(aside, "utf8")) as LockInfo
            } catch {
                // empty too
            }
            if (moved.token !== info.token) await link(aside, this.lockPath).catch(() => {}) // a fresh one: put it back
        } finally {
            await rm(aside, {force: true})
        }
        return true
    }
}
