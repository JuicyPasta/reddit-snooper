// hits the real reddit api, skipped unless these are set:
// REDDIT_APP_ID, REDDIT_APP_SECRET (watcher + reads), REDDIT_USERNAME, REDDIT_PASSWORD (as your bot)
// and REDDIT_REFRESH_TOKEN (the checks before posting). nothing here makes a post
// npm run test:integ

import assert from "node:assert/strict"
import {describe, it} from "node:test"
import {Snooper, type Listing, type Post} from "../../src/index.ts"

const env = process.env
const app = env.REDDIT_APP_ID && env.REDDIT_APP_SECRET ? {appId: env.REDDIT_APP_ID, appSecret: env.REDDIT_APP_SECRET} : null
const bot = app && env.REDDIT_USERNAME && env.REDDIT_PASSWORD ? {...app, username: env.REDDIT_USERNAME, password: env.REDDIT_PASSWORD} : null
const refresh = env.REDDIT_APP_ID && env.REDDIT_REFRESH_TOKEN ? {appId: env.REDDIT_APP_ID, appSecret: env.REDDIT_APP_SECRET ?? "", refreshToken: env.REDDIT_REFRESH_TOKEN} : null
const userAgent = "node:reddit-snooper-integ:v2.0.0 (by /u/juicypasta)"

describe("real reddit, app only", {skip: !app && "no REDDIT_APP_ID / REDDIT_APP_SECRET"}, () => {
    const snooper = new Snooper({auth: app!, userAgent})

    it("gets a token", async () => {
        assert.match(await snooper.api.token(), /^bearer /i)
    })

    it("/api/info", async () => {
        const [post] = await snooper.api.info<Post>(["t3_6arf2r"])
        assert.equal(post?.kind, "t3")
    })

    it("/r/all/new", async () => {
        const listing = await snooper.api.get<Listing<Post>>("r/all/new", {limit: 2})
        assert.equal(listing.data.children.length, 2)
    })

    it("walks sitewide comments in order without repeats for 20s", {timeout: 60_000}, async () => {
        const controller = new AbortController()
        setTimeout(() => controller.abort(), 20_000)
        const watcher = snooper.watch.comments("all", {signal: controller.signal})
        watcher.on("warning", (warning) => console.log("warning:", warning.message))

        const names: string[] = []
        for await (const comment of watcher) names.push(comment.data.name)

        console.log(`${names.length} comments in 20s`)
        assert.ok(names.length > 100)
        assert.equal(new Set(names).size, names.length)
    })
})

describe("real reddit, as the bot", {skip: !bot && "no REDDIT_USERNAME / REDDIT_PASSWORD"}, () => {
    const snooper = new Snooper({auth: bot!, userAgent})

    it("/subreddits/mine/subscriber", async () => {
        const listing = await snooper.api.get<Listing>("subreddits/mine/subscriber", {limit: 2})
        assert.equal(listing.kind, "Listing")
    })

    it("PATCH /api/v1/me/prefs", async () => {
        const prefs = await snooper.api.patch<{over_18: boolean}>("/api/v1/me/prefs", {over_18: false})
        assert.equal(prefs.over_18, false)
    })

    it("POST /api/hide", async () => {
        await snooper.api.post("/api/hide", {id: "t3_6arf2r"})
    })

    it("PUT /api/v1/me/friends", async () => {
        const friend = await snooper.api.put<{name: string}>("/api/v1/me/friends/juicypasta", {name: "juicypasta"})
        assert.equal(friend.name, "juicypasta")
    })
})

describe("real reddit, with a refresh token", {skip: !refresh && "no REDDIT_APP_ID / REDDIT_REFRESH_TOKEN"}, () => {
    const snooper = new Snooper({auth: refresh!, userAgent})

    it("reads r/test's post requirements, flair and rules without posting", async () => {
        const requirements = await snooper.post.requirements("test")
        assert.equal(typeof requirements.is_flair_required, "boolean")
        assert.ok(Array.isArray(await snooper.post.flair("test")))
        assert.ok(Array.isArray(await snooper.post.rules("test")))
        const {problems} = await snooper.post.check("test", {title: "x".repeat(301)})
        assert.equal(problems[0]?.code, "TITLE_TOO_LONG")
    })
})
