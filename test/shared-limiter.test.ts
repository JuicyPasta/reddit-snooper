// the rate limit every process on the machine shares for the archive: spacing across limiters and processes,
// a shared backoff, locks left by crashed or hung processes, and carrying on when the folder can't be written
import assert from "node:assert/strict"
import {spawn} from "node:child_process"
import {existsSync} from "node:fs"
import {mkdtemp, readFile, rm, utimes, writeFile} from "node:fs/promises"
import {hostname, tmpdir} from "node:os"
import {join} from "node:path"
import {pathToFileURL} from "node:url"
import {afterEach, beforeEach, describe, it} from "node:test"
import {SharedLimiter} from "../src/index.ts"

let dir = ""

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "snooper-limit-"))
})

afterEach(async () => {
    await rm(dir, {recursive: true, force: true})
})

// the nth call (from 0) can't go before n gaps after the start. a busy machine only makes them later, so this
// holds however slow the test runs, and a limiter that lets them all through at once fails it
function assertSpaced(times: number[], started: number, gapMs: number): void {
    const sorted = [...times].sort((a, b) => a - b)
    sorted.forEach((time, n) => assert.ok(time - started >= n * gapMs - 5, `call ${n} went ${time - started} ms in, before ${n * gapMs}: ${sorted.map((t) => t - started)}`))
}

// a process that has exited, so its pid is free
function deadPid(): Promise<number> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["-e", ""])
        child.on("error", reject)
        child.on("exit", () => resolve(child.pid!))
    })
}

function run(code: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", code, ...args])
        let out = ""
        let err = ""
        child.stdout.on("data", (chunk: Buffer) => out += chunk)
        child.stderr.on("data", (chunk: Buffer) => err += chunk)
        child.on("error", reject)
        child.on("close", (status) => status === 0 ? resolve(out) : reject(new Error(err)))
    })
}

describe("SharedLimiter", () => {
    it("spaces calls from two limiters on one folder, and cleans up its lock", async () => {
        const one = new SharedLimiter({dir, requestsPerMinute: 600})
        const two = new SharedLimiter({dir, requestsPerMinute: 600})
        const times: number[] = []
        const take = async (limiter: SharedLimiter) => {
            await limiter.take()
            times.push(Date.now())
        }
        const started = Date.now()
        await Promise.all([take(one), take(two), take(one), take(two), take(one)])
        assertSpaced(times, started, 100)
        assert.equal(one.working, true)
        assert.ok(JSON.parse(await readFile(one.statePath, "utf8")).next > 0)
        assert.equal(existsSync(one.lockPath), false)
    })

    it("spaces calls from separate processes", async () => {
        const module = pathToFileURL(join(import.meta.dirname, "../src/shared-limiter.ts")).href
        const code = `
            const {SharedLimiter} = await import(process.argv[1])
            const limiter = new SharedLimiter({dir: process.argv[2], requestsPerMinute: 600})
            const times = []
            for (let i = 0; i < 4; i++) {
                await limiter.take()
                times.push(Date.now())
            }
            console.log(JSON.stringify(times))
        `
        const started = Date.now()
        const outs = await Promise.all([run(code, [module, dir]), run(code, [module, dir])])
        const times = outs.flatMap((out) => JSON.parse(out) as number[])
        assert.equal(times.length, 8)
        assertSpaced(times, started, 100)
    })

    it("holds everyone back when one of them is told to slow down", async () => {
        const one = new SharedLimiter({dir, requestsPerMinute: 6000})
        const two = new SharedLimiter({dir, requestsPerMinute: 6000})
        await one.take()
        const started = Date.now()
        await one.backoff(300)
        await two.take()
        assert.ok(Date.now() - started >= 290, `waited ${Date.now() - started} ms`)
    })

    it("clears a lock left by a process that died", async () => {
        await writeFile(join(dir, "archive-limit.lock"), JSON.stringify({token: "gone", pid: await deadPid(), host: hostname()}))
        const limiter = new SharedLimiter({dir, requestsPerMinute: 600, staleMs: 60_000})
        const started = Date.now()
        await limiter.take()
        assert.ok(Date.now() - started < 1000)
        assert.equal(limiter.working, true)
        assert.equal(existsSync(limiter.lockPath), false)
    })

    it("clears a lock that's been held too long, even by a live process", async () => {
        // this process, so it's alive: only its age gives it away
        await writeFile(join(dir, "archive-limit.lock"), JSON.stringify({token: "hung", pid: process.pid, host: hostname()}))
        const limiter = new SharedLimiter({dir, requestsPerMinute: 600, staleMs: 300})
        const started = Date.now()
        await limiter.take()
        const waited = Date.now() - started
        assert.ok(waited >= 250 && waited < 2000, `waited ${waited} ms`)
        assert.equal(limiter.working, true)
    })

    it("clears an old lock it can't read", async () => {
        const lock = join(dir, "archive-limit.lock")
        await writeFile(lock, "")
        const minuteAgo = new Date(Date.now() - 60_000)
        await utimes(lock, minuteAgo, minuteAgo)
        const limiter = new SharedLimiter({dir, requestsPerMinute: 600})
        const started = Date.now()
        await limiter.take()
        assert.ok(Date.now() - started < 1000)
    })

    it("ignores a state file from a broken clock", async () => {
        await writeFile(join(dir, "archive-limit.json"), JSON.stringify({next: Date.now() + 86_400_000, blockedUntil: Date.now() + 86_400_000}))
        const limiter = new SharedLimiter({dir, requestsPerMinute: 600})
        const started = Date.now()
        await limiter.take()
        assert.ok(Date.now() - started < 1000)
    })

    it("carries on alone when the folder can't be written", async () => {
        await writeFile(join(dir, "file"), "not a folder")
        const limiter = new SharedLimiter({dir: join(dir, "file", "inside"), requestsPerMinute: 600})
        const started = Date.now()
        await limiter.take()
        await limiter.take()
        await limiter.backoff(10_000)
        await limiter.take()
        assert.ok(Date.now() - started < 1000)
        assert.equal(limiter.working, false)
    })

    it("lets go of a wait when it's aborted", async () => {
        const limiter = new SharedLimiter({dir, requestsPerMinute: 600})
        await limiter.backoff(5000)
        const controller = new AbortController()
        setTimeout(() => controller.abort(), 50)
        await assert.rejects(limiter.take(controller.signal), {name: "AbortError"})
    })
})
