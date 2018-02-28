// a fake archive and a fake reddit with one thread in them, plus a config folder and the env vars that point
// the cli and the mcp server at all of it. for the cli and mcp tests
import {mkdtemp, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {mockReddit, mockServer, tokenReply, type Handler, type MockReddit, type MockRequest, type MockServer} from "./mock-reddit.ts"

const NOW = Math.floor(Date.now() / 1000)

export const POST = {
    id: "abc12", name: "t3_abc12", subreddit: "fearofflying", title: "Is there an app that predicts turbulence?", author: "nervous_flyer",
    created_utc: NOW - 86_400, score: 5, num_comments: 2, is_self: true, locked: false, archived: false,
    selftext: "Flying JFK to LAX next week. Is there an app that shows turbulence on my route?",
    permalink: "/r/fearofflying/comments/abc12/is_there_an_app_that_predicts_turbulence/"
}

export const LOCKED = {...POST, id: "lock1", name: "t3_lock1", title: "Any turbulence app recommendations?", locked: true, permalink: "/r/fearofflying/comments/lock1/x/"}

// over 180 days old: reddit has archived it, though the archive's copy says archived: false
export const OLD = {...POST, id: "old01", name: "t3_old01", title: "Turbulence forecast app?", created_utc: NOW - 200 * 86_400, permalink: "/r/fearofflying/comments/old01/x/"}

// r/bigsub: a first page of 100 posts, then the archive says slow down for good. r/busy says it from the start
const BIG = Array.from({length: 100}, (_, i) => ({
    ...POST, id: `big${i}`, name: `t3_big${i}`, subreddit: "bigsub", created_utc: NOW - 3_600 * (i + 1), selftext: "",
    title: i === 7 ? "Is there an app that predicts turbulence?" : `post ${i}`, permalink: `/r/bigsub/comments/big${i}/x/`
}))
const SLOW_DOWN = {status: 422, body: {error: "Timeout. Maybe slow down a bit"}}

const SUBREDDITS: Record<string, Record<string, unknown>> = {
    fearofflying:  {display_name: "fearofflying", subscribers: 52_000, public_description: "Overcoming the fear of flying", description: "## Rules\n\n1. Be kind\n2. No advertising", submit_text: "Read the FAQ first", created_utc: 1_300_000_000, over18: false, subreddit_type: "public", retrieved_on: 1_795_592_529},
    learnjapanese: {display_name: "LearnJapanese", subscribers: 1_200_000, public_description: "Learning Japanese", description: "Self promotion goes in the weekly thread", submit_text: "", created_utc: 1_200_000_000, over18: false, subreddit_type: "public", retrieved_on: 1_795_592_529}
}

const comment = (id: string, parent: string, author: string, body: string, replies: unknown[] = [], extra: Record<string, unknown> = {}) => ({
    kind: "t1",
    data: {id, name: `t1_${id}`, link_id: "t3_abc12", parent_id: parent, subreddit: "fearofflying", author, created_utc: NOW - 80_000, score: 3, body, replies: replies.length ? {kind: "Listing", data: {children: replies}} : "", ...extra}
})

export const COMMENTS = [comment("c1", "t3_abc12", "pilot_pete", "Turbli works ok for this", [comment("c2", "t1_c1", "nervous_flyer", "thanks!", [], {is_submitter: true})])]

const RULES = [{short_name: "Advertising/solicitation", kind: "all", description: "Do not advertise products or services.", violation_reason: "Advertising"}]

const listing = (children: unknown[]) => ({kind: "Listing", data: {after: null, before: null, children}})

const archiveHandler: Handler = (req) => {
    const p = req.url.searchParams
    switch (req.url.pathname) {
        case "/api/posts/search": {
            if (!p.get("subreddit") && !p.get("author")) return {status: 400, body: {error: "subreddit or author required"}}
            if (p.get("subreddit") === "busy") return SLOW_DOWN
            if (p.get("subreddit") === "bigsub") return p.get("before") ? SLOW_DOWN : {body: {data: BIG}}
            const before = Number(p.get("before") ?? Infinity)
            return {body: {data: [POST, LOCKED].filter((post) => post.created_utc < before && (!p.get("subreddit") || p.get("subreddit") === "fearofflying"))}}
        }
        case "/api/posts/ids":
            return {body: {data: [POST, LOCKED, OLD].filter((post) => (p.get("ids") ?? "").split(",").includes(post.id))}}
        case "/api/comments/ids":
            return {body: {data: (p.get("ids") ?? "").split(",").includes("c1") ? [{...COMMENTS[0]!.data, replies: ""}] : []}}
        case "/api/comments/tree":
            return {body: {data: COMMENTS}}
        case "/api/comments/search":
            return {body: {data: [{...COMMENTS[0]!.data, replies: ""}]}}
        case "/api/subreddits/rules":
            return {body: {data: (p.get("subreddits") ?? "").toLowerCase().split(",").includes("fearofflying") ? [{subreddit: "fearofflying", rules: RULES, retrieved_on: 1_737_538_211}] : []}}
        case "/api/subreddits/search": {
            const sub = SUBREDDITS[(p.get("subreddit") ?? p.get("subreddit_prefix") ?? "").toLowerCase()]
            return {body: {data: sub ? [sub] : []}}
        }
        default:
            return null
    }
}

let made = 0

export function form(req: MockRequest): Record<string, string> {
    return Object.fromEntries(new URLSearchParams(req.body))
}

const redditHandler: Handler = (req) => {
    const path = req.url.pathname.replace(/\.json$/, "")
    if (path === "/api/info") {
        const ids = (req.url.searchParams.get("id") ?? "").split(",")
        const things = [...[POST, LOCKED].map((post) => ({kind: "t3", data: post})), {...COMMENTS[0]!, data: {...COMMENTS[0]!.data, replies: ""}}]
        return {body: listing(things.filter((thing) => ids.includes(thing.data.name)))}
    }
    if (path === "/api/comment") {
        const f = form(req)
        const id = `new${++made}`
        return {body: {json: {errors: [], data: {things: [{kind: "t1", data: {id, name: `t1_${id}`, link_id: "t3_abc12", parent_id: f["thing_id"], subreddit: "fearofflying", author: "jetcalm_dev", created_utc: NOW, body: f["text"], permalink: `/r/fearofflying/comments/abc12/_/${id}/`}}]}}}}
    }
    if (path === "/api/v1/me") return {body: {name: "jetcalm_dev", created_utc: 1_700_000_000, link_karma: 1, comment_karma: 50, inbox_count: 1}}
    if (path === "/comments/abc12") return {body: [listing([{kind: "t3", data: POST}]), listing(COMMENTS)]}
    if (path === "/api/compose" || path === "/api/del" || path === "/api/read_message") return {body: {json: {errors: []}}}
    if (path === "/message/unread") return {body: listing([{kind: "t1", data: {id: "r1", name: "t1_r1", author: "nervous_flyer", subject: "comment reply", body: "does it work on android?", created_utc: NOW, new: true, context: "/r/fearofflying/comments/abc12/_/r1/?context=3", subreddit: "fearofflying"}}])}
    return null
}

export interface World {
    archive: MockServer
    reddit: MockReddit
    home: string
    env: NodeJS.ProcessEnv
    close(): Promise<void>
}

export async function fakeWorld(options: {signedIn?: boolean, policy?: Record<string, unknown>, www?: Handler} = {}): Promise<World> {
    made = 0
    const archive = await mockServer(archiveHandler)
    const www: Handler = options.www ?? ((req) => {
        if (req.url.pathname === "/api/v1/access_token") return {body: {...tokenReply.body as object, refresh_token: "rt-from-code", scope: "identity read submit edit"}}
        if (req.url.pathname === "/api/v1/revoke_token") return {status: 204, body: ""}
        return null
    })
    const reddit = await mockReddit(www, redditHandler)
    const home = await mkdtemp(join(tmpdir(), "snooper-world-"))
    await writeFile(join(home, "policy.json"), JSON.stringify({minGapMinutes: 0, ownLinks: ["jetcalm.app", "apps.apple.com/app/id6838153728"], ...options.policy}))
    const env: NodeJS.ProcessEnv = {
        REDDIT_SNOOPER_HOME:            home,
        REDDIT_SNOOPER_KEYCHAIN:        "0",
        REDDIT_SNOOPER_ARCHIVE_URL:     archive.url,
        REDDIT_SNOOPER_ARCHIVE_RPM:     "Infinity",
        REDDIT_SNOOPER_ARCHIVE_RETRY_MS: "1",
        REDDIT_SNOOPER_TOKEN_URL:       reddit.endpoints.token,
        REDDIT_SNOOPER_REVOKE_URL:      reddit.www.url + "api/v1/revoke_token",
        REDDIT_SNOOPER_OAUTH_URL:       reddit.endpoints.oauth,
        REDDIT_SNOOPER_PUBLIC_URL:      reddit.endpoints.public,
        REDDIT_SNOOPER_RPM:             "Infinity",
        REDDIT_USER_AGENT:              "node:reddit-snooper-tests:v0 (by /u/test)",
        ...(options.signedIn ? {REDDIT_APP_ID: "app_id", REDDIT_APP_SECRET: "app_secret", REDDIT_REFRESH_TOKEN: "rt"} : {})
    }
    return {
        archive, reddit, home, env,
        close: async () => {
            await archive.close()
            await reddit.close()
            await rm(home, {recursive: true, force: true})
        }
    }
}
