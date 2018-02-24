// snooper.read against a fake reddit: which endpoints it calls with what, and what needs a logged in account
import assert from "node:assert/strict"
import {afterEach, describe, it} from "node:test"
import {Archive, AuthError} from "../src/index.ts"
import {listing, mockReddit, testSnooper, tokenReply, type Handler, type MockReddit} from "./support/mock-reddit.ts"

let reddit: MockReddit | null = null

afterEach(async () => {
    await reddit?.close()
    reddit = null
})

const app = {appId: "a", appSecret: "b"}
const user = {appId: "a", appSecret: "b", refreshToken: "rt"}

async function fake(oauth: Handler): Promise<MockReddit> {
    reddit = await mockReddit((req) => req.url.pathname === "/api/v1/access_token" ? tokenReply : null, oauth)
    return reddit
}

const path = (r: MockReddit, i = -1) => r.oauth.requests.at(i)!.url.pathname.replace(/\.json$/, "")
const query = (r: MockReddit, i = -1) => Object.fromEntries(r.oauth.requests.at(i)!.url.searchParams)

describe("read", () => {
    it("gets a thread with its comments, or from one comment down", async () => {
        const r = await fake(() => ({body: [listing("t3", [1]), listing("t1", [2, 3])]}))
        const snooper = testSnooper(r, {auth: app})
        const thread = await snooper.read.thread("t3_1", {limit: 50, depth: 3})
        assert.equal(thread.post.data.id, "1")
        assert.equal(thread.comments.length, 2)
        assert.equal(path(r), "/comments/1")
        assert.equal(query(r)["limit"], "50")
        assert.equal(query(r)["depth"], "3")

        await snooper.read.thread("1", {comment: "t1_3"})
        assert.equal(query(r)["comment"], "3")
        assert.equal(query(r)["context"], "3")
    })

    it("searches one subreddit or all of reddit", async () => {
        const r = await fake(() => ({body: listing("t3", [1, 2])}))
        const snooper = testSnooper(r, {auth: app})
        assert.equal((await snooper.read.search("turbulence app", {subreddit: "r/fearofflying", sort: "new", time: "month"})).length, 2)
        assert.equal(path(r), "/r/fearofflying/search")
        assert.deepEqual({...query(r), raw_json: undefined}, {q: "turbulence app", restrict_sr: "1", sort: "new", t: "month", limit: "25", type: "link", raw_json: undefined})

        await snooper.read.search("turbulence app")
        assert.equal(path(r), "/search")
        assert.equal(query(r)["restrict_sr"], undefined)

        await snooper.read.listing("fearofflying", {sort: "top", time: "week", limit: 10})
        assert.equal(path(r), "/r/fearofflying/top")
        assert.equal(query(r)["t"], "week")
        await assert.rejects(snooper.read.listing("not a sub!"), TypeError)
    })

    it("about, rules, wiki and users work with app only auth", async () => {
        const r = await fake((req) => {
            const p = req.url.pathname.replace(/\.json$/, "")
            if (p === "/r/asknyc/about") return {body: {kind: "t5", data: {display_name: "AskNYC", subscribers: 700_000}}}
            if (p === "/r/asknyc/about/rules") return {body: {rules: [{short_name: "No self promotion", kind: "all", description: "", violation_reason: ""}]}}
            if (p === "/r/asknyc/wiki/faq") return {body: {kind: "wikipage", data: {content_md: "# faq", revision_date: 1}}}
            if (p === "/user/someone/about") return {body: {kind: "t2", data: {name: "someone", created_utc: 1, link_karma: 2, comment_karma: 3}}}
            if (p === "/user/someone/overview") return {body: listing("t1", [5])}
            return null
        })
        const snooper = testSnooper(r, {auth: app})
        assert.equal((await snooper.read.about("asknyc")).subscribers, 700_000)
        assert.equal((await snooper.read.rules("r/asknyc"))[0]!.short_name, "No self promotion")
        assert.equal((await snooper.read.wiki("asknyc", "/faq/")).content_md, "# faq")
        const someone = await snooper.read.user("u/someone", {limit: 5})
        assert.equal(someone.about.comment_karma, 3)
        assert.equal(someone.recent[0]!.kind, "t1")
        assert.equal(query(r)["limit"], "5")
    })

    it("me and the inbox need a logged in account, before any request", async () => {
        const r = await fake((req) => {
            const p = req.url.pathname.replace(/\.json$/, "")
            if (p === "/api/v1/me") return {body: {name: "bot", created_utc: 1, link_karma: 1, comment_karma: 1}}
            if (p === "/message/unread" || p === "/message/inbox") return {body: listing("t1", [7])}
            if (p === "/api/read_message") return {body: {}}
            return null
        })
        const appOnly = testSnooper(r, {auth: app})
        await assert.rejects(appOnly.read.me(), AuthError)
        await assert.rejects(appOnly.read.inbox(), AuthError)
        assert.equal(r.oauth.requests.length, 0)

        const bot = testSnooper(r, {auth: user})
        assert.equal((await bot.read.me()).name, "bot")
        await bot.read.inbox({unread: false, limit: 5})
        assert.equal(path(r), "/message/inbox")
        await bot.read.markRead(["t1_7", "t4_8"])
        assert.equal(new URLSearchParams(r.oauth.requests.at(-1)!.body).get("id"), "t1_7,t4_8")
    })

    it("hands out one archive, using the snooper's user agent", () => {
        const snooper = testSnooper({endpoints: {token: "x", public: "http://127.0.0.1:1/", oauth: "http://127.0.0.1:1/"}} as MockReddit, {userAgent: "my-agent"})
        assert.ok(snooper.archive instanceof Archive)
        assert.equal(snooper.archive, snooper.archive)
        assert.equal(snooper.archive.userAgent, "my-agent")
    })
})
