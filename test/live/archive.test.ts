// real world reads through the real archive (https://arctic-shift.photon-reddit.com), no keys needed.
// it's a shared free service: these go slow on purpose and only read. npm run test:live (builds first)

import assert from "node:assert/strict"
import {spawn} from "node:child_process"
import {fileURLToPath} from "node:url"
import {describe, it} from "node:test"
import {Archive, findRequests, flattenComments, postView, type PostSource} from "../../src/index.ts"

const archive = new Archive({userAgent: "node:reddit-snooper-live-tests:v2.2.0 (by /u/juicypasta)"})
const CLI = fileURLToPath(new URL("../../dist/esm/cli.js", import.meta.url))
const slow = {timeout: 180_000}

function run(args: string[], input?: string): Promise<{code: number, out: string, err: string}> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI, ...args], {env: {...process.env, REDDIT_SNOOPER_HOME: "/nonexistent-reddit-snooper-home", REDDIT_SNOOPER_KEYCHAIN: "0", REDDIT_APP_ID: ""}})
        let out = ""
        let err = ""
        child.stdout.on("data", (chunk: Buffer) => out += chunk)
        child.stderr.on("data", (chunk: Buffer) => err += chunk)
        child.on("error", reject)
        child.on("close", (code) => resolve({code: code ?? 1, out, err}))
        child.stdin.end(input ?? "")
    })
}

describe("live: the archive", () => {
    it("reads subreddits' rules, self promotion ones included", slow, async () => {
        const rules = await archive.rules(["LearnJapanese", "fearofflying"])
        assert.ok(rules["LearnJapanese"]!.length >= 3)
        assert.ok(rules["fearofflying"]!.length >= 3)
        const promo = rules["fearofflying"]!.find((rule) => /advertis|promot|solicit/i.test(rule.short_name + rule.description))
        assert.ok(promo, "r/fearofflying has a rule about advertising")
    })

    it("reads the r/redditdev post about the api changes, with its comments", slow, async () => {
        const [post] = await archive.byId(["t3_1oug31u"])
        assert.equal(post?.kind, "t3")
        const view = postView(post!)
        assert.equal(view.subreddit, "redditdev")
        assert.match(view.title + (view.text ?? ""), /api|developer|access/i)

        const tree = await archive.tree("1oug31u", {limit: 100})
        const flat = flattenComments(tree, {maxComments: 50})
        assert.ok(flat.comments.length > 5, `${flat.comments.length} comments`)
        assert.ok(flat.comments.every((comment) => comment.post === "t3_1oug31u"))
        assert.ok(flat.comments.some((comment) => (comment.depth ?? 0) > 0), "has replies, not just top level")
    })

    it("finds comments that mention Shotsy in r/Zepbound", slow, async () => {
        const comments = await archive.comments({subreddit: "Zepbound", body: "shotsy", after: "180d", limit: 25})
        assert.ok(comments.length > 0)
        for (const comment of comments) {
            assert.equal(comment.data.subreddit.toLowerCase(), "zepbound")
            assert.match(comment.data.body, /shotsy/i)
        }
    })

    it("knows how big r/AskNYC is", slow, async () => {
        const about = await archive.subreddit("asknyc")
        assert.equal(about?.display_name.toLowerCase(), "asknyc")
        assert.ok((about?.subscribers ?? 0) > 100_000, `${about?.subscribers} subscribers`)
    })

    it("lists and reads a subreddit's wiki", slow, async () => {
        const pages = await archive.wikiPages("LearnJapanese")
        assert.ok(pages.length > 0)
        const page = pages.map((path) => path.split("/wiki/")[1] ?? path).find((name) => /^(index|faq|resources)$/i.test(name)) ?? pages[0]!.split("/wiki/")[1]!
        const wiki = await archive.wiki("LearnJapanese", page)
        assert.ok((wiki?.content_md.length ?? 0) > 100)
    })

    it("pages a whole subreddit window and finds people asking about turbulence", slow, async () => {
        const source: PostSource = {
            name:        "archive",
            searchPosts: (sub, term, since, limit, signal) => archive.posts({subreddit: sub, query: term, after: since, limit, signal}),
            scan:        (sub, since, max, signal, onPage) => archive.allPosts({subreddit: sub, after: since, max, signal, onPage})
        }
        const found = await findRequests(source, {subreddits: ["fearofflying"], terms: ["turbulence", "turbulent", "bumpy"], since: "60d", includeClosed: true})
        assert.deepEqual(found.errors, [])
        assert.ok(found.searched[0]!.found > 100, `read ${found.searched[0]!.found} posts`)
        for (const candidate of found.candidates) {
            assert.ok(candidate.requestScore >= 4)
            assert.ok(candidate.terms.length > 0)
            assert.equal(candidate.subreddit.toLowerCase(), "fearofflying")
        }
        console.log(`  ${found.candidates.length} requests in ${found.searched[0]!.found} posts:\n` + found.candidates.slice(0, 5).map((c) => `  [${c.requestScore}] ${c.title}`).join("\n"))
    })
})

describe("live: the command and the mcp server", () => {
    it("reads a thread on the command line, as text", slow, async () => {
        const ran = await run(["thread", "https://www.reddit.com/r/redditdev/comments/1oug31u/", "--text", "--max-comments", "5", "--max-text", "200"])
        assert.equal(ran.code, 0, ran.out + ran.err)
        assert.match(ran.out, /^r\/redditdev · u\//)
        assert.match(ran.out, /\n- u\/\S+ .* · t1_/)
    })

    it("answers an mcp client over stdio", slow, async () => {
        const messages = [
            {jsonrpc: "2.0", id: 1, method: "initialize", params: {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "live-test", version: "1"}}},
            {jsonrpc: "2.0", method: "notifications/initialized"},
            {jsonrpc: "2.0", id: 2, method: "tools/list"},
            {jsonrpc: "2.0", id: 3, method: "tools/call", params: {name: "rules", arguments: {subreddits: ["LearnJapanese"]}}},
            {jsonrpc: "2.0", id: 4, method: "tools/call", params: {name: "search", arguments: {query: "app", subreddit: "LearnJapanese", since: "30d", limit: 5, format: "text"}}}
        ]
        const ran = await run(["mcp"], messages.map((m) => JSON.stringify(m)).join("\n") + "\n")
        assert.equal(ran.code, 0, ran.err)
        const replies = new Map(ran.out.trim().split("\n").map((line) => JSON.parse(line) as {id: number, result: any}).map((reply) => [reply.id, reply.result]))
        assert.equal(replies.get(1).serverInfo.name, "reddit-snooper")
        assert.ok(replies.get(2).tools.length >= 19)
        assert.equal(replies.get(3).isError, false, replies.get(3).content[0].text)
        assert.ok(JSON.parse(replies.get(3).content[0].text).rules.LearnJapanese.length >= 3)
        assert.equal(replies.get(4).isError, false, replies.get(4).content[0].text)
        assert.match(replies.get(4).content[0].text, /r\/LearnJapanese/)
    })
})
