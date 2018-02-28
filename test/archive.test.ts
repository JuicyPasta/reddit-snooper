// the archive reader (Arctic Shift) against a fake archive: the queries it sends, paging, and backing off when it's busy
import assert from "node:assert/strict"
import {mkdtemp, rm} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {afterEach, describe, it} from "node:test"
import {ApiError, Archive, toDate, type Post} from "../src/index.ts"
import {mockServer, type Handler, type MockServer} from "./support/mock-reddit.ts"

let server: MockServer | null = null

afterEach(async () => {
    await server?.close()
    server = null
})

async function fakeArchive(handler: Handler): Promise<{archive: Archive, server: MockServer}> {
    server = await mockServer(handler)
    return {archive: new Archive({url: server.url, requestsPerMinute: Infinity, retryBaseMs: 1}), server}
}

const q = (s: MockServer, i = -1) => Object.fromEntries(s.requests.at(i)!.url.searchParams)

function post(id: string, created: number, extra: Record<string, unknown> = {}) {
    return {id, name: `t3_${id}`, subreddit: "fearofflying", title: `post ${id}`, author: "someone", created_utc: created, selftext: "", ...extra}
}

describe("toDate", () => {
    const now = Date.parse("2026-12-06T12:00:00Z")

    it("reads how long ago, unix seconds or ms, and dates", () => {
        assert.equal(toDate("30d", now).toISOString(), "2026-11-06T12:00:00.000Z")
        assert.equal(toDate("12h", now).toISOString(), "2026-12-06T00:00:00.000Z")
        assert.equal(toDate("90m", now).toISOString(), "2026-12-06T10:30:00.000Z")
        assert.equal(toDate("2w", now).toISOString(), "2026-11-22T12:00:00.000Z")
        assert.equal(toDate(1_700_000_000).getTime(), 1_700_000_000_000)
        assert.equal(toDate(1_700_000_000_000).getTime(), 1_700_000_000_000)
        assert.equal(toDate("1700000000").getTime(), 1_700_000_000_000)
        assert.equal(toDate("2026-12-01").toISOString(), "2026-12-01T00:00:00.000Z")
        assert.throws(() => toDate("soon"), TypeError)
    })
})

describe("archive", () => {
    it("searches posts with clean names, unix second dates and its defaults", async () => {
        const {archive, server} = await fakeArchive(() => ({body: {data: [post("abc", 1_790_000_000)]}}))
        const posts = await archive.posts({subreddit: "r/fearofflying/", author: "u/someone", query: "turbulence app", after: "2026-11-01T00:00:00Z"})

        assert.equal(server.requests[0]!.url.pathname, "/api/posts/search")
        assert.deepEqual(q(server), {subreddit: "fearofflying", author: "someone", query: "turbulence app", after: String(Date.parse("2026-11-01T00:00:00Z") / 1000), limit: "25", sort: "desc"})
        assert.match(String(server.requests[0]!.headers["user-agent"]), /reddit-snooper/)
        assert.deepEqual(posts, [{kind: "t3", data: post("abc", 1_790_000_000)}])
    })

    it("refuses limits it can't do before asking", async () => {
        const {archive, server} = await fakeArchive(() => ({body: {data: []}}))
        await assert.rejects(archive.posts({subreddit: "x", limit: 101}), RangeError)
        await assert.rejects(archive.comments({subreddit: "x", limit: 0}), RangeError)
        assert.equal(server.requests.length, 0)
    })

    it("waits and tries again when it says slow down, 429s and 5xx", async () => {
        const {archive, server} = await fakeArchive((_req, n) => n === 1 ? {status: 422, body: {error: "Timeout. Maybe slow down a bit"}}
            : n === 2 ? {status: 503, body: "busy"}
            : n === 3 ? {status: 429, body: {error: "Too many requests"}}
            : {body: {data: [post("ok", 1)]}})
        const posts = await archive.posts({subreddit: "x"})
        assert.equal(posts[0]!.data.id, "ok")
        assert.equal(server.requests.length, 4)
    })

    it("gives up after 4 retries with a hint to narrow the search", async () => {
        const {archive, server} = await fakeArchive(() => ({status: 422, body: {error: "Timeout. Maybe slow down a bit"}}))
        await assert.rejects(archive.posts({subreddit: "x", query: "a"}), (err: unknown) => {
            assert.ok(err instanceof ApiError)
            assert.match(err.message, /422.*slow down.*narrow it/s)
            assert.equal(err.status, 422)
            return true
        })
        assert.equal(server.requests.length, 5)
    })

    it("waits 1, 2, 4 and then 12 steps between tries, so a bad minute doesn't sink a scan", async () => {
        server = await mockServer(() => ({status: 422, body: {error: "Timeout. Maybe slow down a bit"}}))
        const archive = new Archive({url: server.url, requestsPerMinute: Infinity, retryBaseMs: 20})
        await assert.rejects(archive.posts({subreddit: "x"}), ApiError)
        const at = server.requests.map((req) => req.at)
        const gaps = at.slice(1).map((time, i) => time - at[i]!)
        assert.equal(gaps.length, 4)
        // 20, 40, 80, 240 ms, give or take the timers
        for (const [i, step] of [1, 2, 4, 12].entries()) assert.ok(gaps[i]! >= step * 20 - 5 && gaps[i]! < step * 40 + 200, `gap ${i}: ${gaps[i]} ms`)
    })

    it("stops retrying once a call has used its time", async () => {
        server = await mockServer(() => ({status: 422, body: {error: "Timeout. Maybe slow down a bit"}}))
        const archive = new Archive({url: server.url, requestsPerMinute: Infinity, retryBaseMs: 20, retryBudgetMs: 70})
        await assert.rejects(archive.posts({subreddit: "x"}), ApiError)
        assert.equal(server.requests.length, 3) // waited 20 and 40, the next 80 would go past 70
    })

    it("waits out a 429 until its window resets", async () => {
        server = await mockServer((_req, n) => n === 1 ? {status: 429, headers: {"x-ratelimit-reset": "0.3"}, body: {error: "Too many requests"}} : {body: {data: []}})
        const archive = new Archive({url: server.url, requestsPerMinute: Infinity, retryBaseMs: 1})
        await archive.posts({subreddit: "x"})
        assert.ok(server.requests[1]!.at - server.requests[0]!.at >= 290)
    })

    it("doesn't retry a plain no", async () => {
        const {archive, server} = await fakeArchive(() => ({status: 400, body: {error: "Invalid parameter: sort"}}))
        await assert.rejects(archive.posts({subreddit: "x"}), /Invalid parameter: sort/)
        assert.equal(server.requests.length, 1)
    })

    it("pages back through a window for allPosts, without losing posts that share a second", async () => {
        // 250 posts, two per second, newest first
        const all = Array.from({length: 250}, (_, i) => post(`p${i}`, 2_000_000 - Math.floor(i / 2)))
        const {archive, server} = await fakeArchive((req) => {
            const before = Number(req.url.searchParams.get("before") ?? Infinity)
            const limit = Number(req.url.searchParams.get("limit"))
            return {body: {data: all.filter((p) => p.created_utc < before).slice(0, limit)}}
        })

        const posts = await archive.allPosts({subreddit: "x", after: 1})
        assert.equal(posts.length, 250)
        assert.equal(new Set(posts.map((p) => p.data.id)).size, 250)
        assert.ok(server.requests.length >= 3 && server.requests.length <= 4)
        assert.equal(q(server, 0)["limit"], "100")

        const some = await archive.allPosts({subreddit: "x", after: 1, max: 150})
        assert.equal(some.length, 150)

        // each page's new posts as they come
        const pages: Post[][] = []
        const counted = await archive.allPosts({subreddit: "x", after: 1, max: 150, onPage: (page) => pages.push(page)})
        assert.deepEqual(pages.map((page) => page.length), [100, 50])
        assert.deepEqual(pages.flat().map((p) => p.data.id), counted.map((p) => p.data.id))
    })

    it("spaces calls from every process that shares its folder", async () => {
        const dir = await mkdtemp(join(tmpdir(), "snooper-archive-limit-"))
        try {
            server = await mockServer(() => ({body: {data: []}}))
            // two readers, like two agents' processes: 600 a minute between them is one call per 100 ms
            const one = new Archive({url: server.url, requestsPerMinute: 600, sharedLimitDir: dir})
            const two = new Archive({url: server.url, requestsPerMinute: 600, sharedLimitDir: dir})
            const started = Date.now()
            await Promise.all([one.posts({subreddit: "a"}), two.posts({subreddit: "b"}), one.posts({subreddit: "c"}), two.posts({subreddit: "d"})])
            // the nth call can't arrive before n gaps after the start (a slow machine only makes it later)
            const at = server.requests.map((req) => req.at - started).sort((a, b) => a - b)
            at.forEach((time, n) => assert.ok(time >= n * 100 - 5, `call ${n} came ${time} ms in: ${at}`))
        } finally {
            await rm(dir, {recursive: true, force: true})
        }
    })

    it("gets comments, trees, and things by id (posts and comments apart)", async () => {
        const {archive, server} = await fakeArchive((req) => {
            if (req.url.pathname === "/api/posts/ids") return {body: {data: [post("abc", 1)]}}
            if (req.url.pathname === "/api/comments/ids") return {body: {data: [{id: "xyz", link_id: "t3_abc", body: "hi"}]}}
            return {body: {data: []}}
        })
        const found = await archive.byId(["t3_abc", "def", "t1_xyz"])
        assert.deepEqual(found.map((t) => t.kind), ["t3", "t1"])
        assert.equal(q(server, 0)["ids"], "abc,def")
        assert.equal(q(server, 1)["ids"], "xyz")

        await archive.comments({post: "t3_abc", body: "shotsy", parent: "t1_xyz"})
        assert.equal(server.requests.at(-1)!.url.pathname, "/api/comments/search")
        assert.equal(q(server)["link_id"], "abc")
        assert.equal(q(server)["body"], "shotsy")
        assert.equal(q(server)["parent_id"], "t1_xyz")

        await archive.tree("abc", {limit: 50})
        assert.equal(server.requests.at(-1)!.url.pathname, "/api/comments/tree")
        assert.deepEqual(q(server), {link_id: "t3_abc", limit: "50"})
    })

    it("keys rules by the name you asked with, and finds subreddits by name", async () => {
        const {archive, server} = await fakeArchive((req) => {
            if (req.url.pathname === "/api/subreddits/rules") return {body: {data: [{subreddit: "fearofflying", rules: [{short_name: "No ads", description: "Do not advertise", kind: "all"}], retrieved_on: 1_737_538_211}]}}
            if (req.url.pathname === "/api/subreddits/search") return {body: {data: [{display_name: "AskNYCity", subscribers: 5}, {display_name: "AskNYC", subscribers: 700_000}]}}
            if (req.url.pathname === "/api/subreddits/wikis") return {body: {data: [{path: "/r/LearnJapanese/wiki/faq", content: "# faq", revision_date: 1406101787, retrieved_on: 1737152026}]}}
            return null
        })

        const rules = await archive.rules(["FearOfFlying", "r/nope"])
        assert.deepEqual(Object.keys(rules), ["FearOfFlying", "nope"])
        assert.equal(rules["FearOfFlying"]![0]!.short_name, "No ads")
        assert.deepEqual(rules["nope"], [])
        assert.equal(q(server)["subreddits"], "FearOfFlying,nope")

        // with the date it copied them, and null where it has none (not the same as no rules)
        const snapshots = await archive.ruleSnapshots(["FearOfFlying", "r/nope"])
        assert.equal(snapshots["FearOfFlying"]!.retrieved_on, 1_737_538_211)
        assert.equal(snapshots["FearOfFlying"]!.rules[0]!.short_name, "No ads")
        assert.equal(snapshots["nope"], null)

        assert.equal((await archive.subreddit("asknyc"))?.subscribers, 700_000)
        assert.deepEqual(q(server), {subreddit: "asknyc", limit: "1"})

        assert.equal((await archive.wiki("LearnJapanese", "/faq/"))?.content_md, "# faq")
        assert.equal(q(server)["paths"], "/r/LearnJapanese/wiki/faq")
    })

    it("looks a subreddit up by prefix when the name finds nothing, and says null when neither does", async () => {
        const {archive, server} = await fakeArchive((req) => {
            if (req.url.searchParams.has("subreddit")) return {body: {data: []}}
            return {body: {data: [{display_name: "AskNYC", subscribers: 700_000}]}}
        })
        assert.equal((await archive.subreddit("ASKNYC"))?.display_name, "AskNYC")
        assert.deepEqual(server.requests.map((req) => Object.fromEntries(req.url.searchParams)), [{subreddit: "ASKNYC", limit: "1"}, {subreddit_prefix: "ASKNYC", limit: "10"}])
        assert.equal(await archive.subreddit("nosuchsub"), null)
    })
})
