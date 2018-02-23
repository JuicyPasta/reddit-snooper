import assert from "node:assert/strict"
import {mkdtemp, rm, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {afterEach, describe, it} from "node:test"
import {
    ApiError, AuthError, checkDraft, parseRateLimitWait, RateLimitError, RedditError, Snooper, SnooperError, ValidationError,
    type Comment, type Post, type PostRequirements, type RefreshTokenAuth
} from "../src/index.ts"
import {mockReddit, mockServer, mockWebSocket, PNG, testSnooper, thing, tokenReply, type Handler, type MockReddit, type MockRequest, type MockServer, type MockWebSocket} from "./support/mock-reddit.ts"

const bot: RefreshTokenAuth = {appId: "my_app_id", appSecret: "my_secret", refreshToken: "my_refresh_token"}

let reddit: MockReddit | null = null
let extra: (MockServer | MockWebSocket)[] = []

afterEach(async () => {
    await reddit?.close()
    for (const server of extra) await server.close()
    reddit = null
    extra = []
})

async function postingReddit(oauth: Handler): Promise<MockReddit> {
    reddit = await mockReddit((req) => req.url.pathname === "/api/v1/access_token" ? tokenReply : null, oauth)
    return reddit
}

function botSnooper(r: MockReddit, options: {retryRateLimitedActions?: boolean} = {}) {
    return testSnooper(r, {auth: bot, ...options})
}

function form(req: MockRequest): Record<string, string> {
    return Object.fromEntries(new URLSearchParams(req.body))
}

function submitted(id: string, sub = "LearnJapanese") {
    return {body: {json: {errors: [], data: {url: `https://www.reddit.com/r/${sub}/comments/${id}/a_title/`, drafts_count: 0, id, name: `t3_${id}`}}}}
}

function said(...errors: string[][]) {
    return {body: {json: {errors}}}
}

const calls = (r: MockReddit, path: string) => r.oauth.requests.filter((req) => req.url.pathname === path)

describe("posting", () => {
    describe("auth", () => {
        it("needs a logged in account, at compile time and before any request", async () => {
            const r = await postingReddit(() => submitted("abc"))
            const appOnly = testSnooper(r, {auth: {appId: "a", appSecret: "b"}})

            // @ts-expect-error app only auth can't post
            await assert.rejects(appOnly.post.text("test", {title: "hi"}), AuthError)
            // @ts-expect-error neither can no auth
            await assert.rejects(new Snooper({endpoints: r.endpoints}).post.reply("t3_abc", "hi"), /username \+ password or a refreshToken/)
            assert.equal(r.www.requests.length + r.oauth.requests.length, 0)

            // a logged in one can
            const password = testSnooper(r, {auth: {appId: "a", appSecret: "b", username: "bot", password: "hunter2"}})
            assert.equal((await password.post.text("test", {title: "hi"})).id, "abc")
        })

        it("logs in with a refresh token, with or without a secret", async () => {
            const r = await postingReddit(() => submitted("abc"))
            await botSnooper(r).post.text("test", {title: "hi"})
            const token = r.www.requests[0]!
            assert.deepEqual(form(token), {grant_type: "refresh_token", refresh_token: "my_refresh_token"})
            assert.equal(token.headers.authorization, "Basic " + Buffer.from("my_app_id:my_secret").toString("base64"))

            // installed apps don't have a secret
            await testSnooper(r, {auth: {appId: "installed", appSecret: "", refreshToken: "tok"}}).api.token()
            assert.equal(r.www.requests[1]!.headers.authorization, "Basic " + Buffer.from("installed:").toString("base64"))

            assert.throws(() => new Snooper({auth: {appId: "a", appSecret: ""}}), /appSecret/)
            // @ts-expect-error one or the other
            assert.throws(() => new Snooper({auth: {appId: "a", appSecret: "b", username: "u", password: "p", refreshToken: "t"}}), /not both/)
        })
    })

    describe("submitting", () => {
        it("makes a text post with flair and hands back what reddit made", async () => {
            const r = await postingReddit(() => submitted("1abc2d"))
            const post = await botSnooper(r).post.text("r/LearnJapanese", {
                title:     "I made a free word grouping game for kanji compounds",
                text:      "it's called dango chains",
                flairId:   "f1a1r-1d",
                flairText: "Resources"
            })

            assert.deepEqual(post, {
                pending:   false,
                id:        "1abc2d",
                name:      "t3_1abc2d",
                url:       "https://www.reddit.com/r/LearnJapanese/comments/1abc2d/a_title/",
                permalink: "/r/LearnJapanese/comments/1abc2d/a_title/"
            })
            const req = calls(r, "/api/submit")[0]!
            assert.equal(req.method, "POST")
            assert.equal(req.headers.authorization, "bearer abc123")
            assert.deepEqual(form(req), {
                api_type: "json", sr: "LearnJapanese", kind: "self",
                title: "I made a free word grouping game for kanji compounds", text: "it's called dango chains",
                flair_id: "f1a1r-1d", flair_text: "Resources",
                nsfw: "false", spoiler: "false", sendreplies: "true", validate_on_submit: "true"
            })
        })

        it("makes link posts, and only resubmits when asked to", async () => {
            const r = await postingReddit(() => submitted("l1nk"))
            const snooper = botSnooper(r)
            await snooper.post.link("test", {title: "a link", url: "https://example.com/app", nsfw: true, spoiler: true, sendReplies: false})
            await snooper.post.link("test", {title: "again", url: "https://example.com/app", resubmit: true})

            const [first, second] = calls(r, "/api/submit").map(form)
            assert.equal(first!.kind, "link")
            assert.equal(first!.url, "https://example.com/app")
            assert.equal(first!.resubmit, undefined)
            assert.equal(first!.nsfw, "true")
            assert.equal(first!.spoiler, "true")
            assert.equal(first!.sendreplies, "false")
            assert.equal(second!.resubmit, "true")
        })

        it("makes image posts: upload lease, s3, submit, then the post id over the websocket", async () => {
            const dir = await mkdtemp(join(tmpdir(), "snooper-"))
            const file = join(dir, "screenshot.png")
            await writeFile(file, PNG)

            const s3 = await mockServer(() => ({status: 201, body: "<PostResponse><Location>ok</Location></PostResponse>"}))
            const ws = await mockWebSocket({type: "success", payload: {redirect: "https://www.reddit.com/r/test/comments/1mg0k/a_title/"}})
            extra.push(s3, ws)
            const s3Host = new URL(s3.url).host

            const r = await postingReddit((req) => {
                if (req.url.pathname === "/api/media/asset.json") {
                    return {body: {
                        args:  {action: `//${s3Host}/bucket`, fields: [{name: "acl", value: "private"}, {name: "key", value: "rte_images/k3y"}, {name: "policy", value: "p0l1cy"}]},
                        asset: {asset_id: "k3y", processing_state: "incomplete", websocket_url: ws.url + "asset"}
                    }}
                }
                return {body: {json: {errors: [], data: {user_submitted_page: "https://www.reddit.com/user/bot/submitted/", websocket_url: ws.url + "rte_images/k3y?m=abc"}}}}
            })

            try {
                const post = await botSnooper(r).post.image("test", {title: "a screenshot", image: file})
                assert.equal(post.pending, false)
                assert.equal(post.pending === false && post.name, "t3_1mg0k")

                // asked for a lease for the right file
                assert.deepEqual(form(calls(r, "/api/media/asset.json")[0]!), {filepath: "screenshot.png", mimetype: "image/png"})

                // posted the lease's fields then the file to s3, without our reddit token
                const upload = s3.requests[0]!
                assert.equal(upload.url.pathname, "/bucket")
                assert.equal(upload.headers.authorization, undefined)
                const sent = await new Request("http://s3/", {method: "POST", headers: {"content-type": upload.headers["content-type"]!}, body: upload.raw}).formData()
                assert.deepEqual([...sent.keys()], ["acl", "key", "policy", "file"])
                assert.equal(sent.get("key"), "rte_images/k3y")
                const sentFile = sent.get("file") as File
                assert.equal(sentFile.name, "screenshot.png")
                assert.equal(sentFile.type, "image/png")
                assert.deepEqual(Buffer.from(await sentFile.arrayBuffer()), PNG)

                // submitted the uploaded url, then listened on the websocket reddit handed back
                const submit = form(calls(r, "/api/submit")[0]!)
                assert.equal(submit.kind, "image")
                assert.equal(submit.url, `http://${s3Host}/bucket/rte_images/k3y`)
                assert.deepEqual(ws.connections, ["/rte_images/k3y?m=abc"])
            } finally {
                await rm(dir, {recursive: true})
            }
        })

        it("gives back a pending post when the websocket doesn't say in time, and an error when it says failed", async () => {
            const s3 = await mockServer(() => ({status: 201, body: ""}))
            const quiet = await mockWebSocket(null)
            const failed = await mockWebSocket({type: "failed", payload: {}})
            extra.push(s3, quiet, failed)
            let socket = quiet.url

            const r = await postingReddit((req) => req.url.pathname === "/api/media/asset.json"
                ? {body: {args: {action: `//${new URL(s3.url).host}/b`, fields: [{name: "key", value: "k"}]}, asset: {asset_id: "k"}}}
                : {body: {json: {errors: [], data: {user_submitted_page: "https://www.reddit.com/user/bot/submitted/", websocket_url: socket}}}})
            const snooper = botSnooper(r)

            const started = Date.now()
            const pending = await snooper.post.image("test", {title: "t", image: PNG, websocketTimeoutMs: 200})
            assert.deepEqual(pending, {pending: true, reason: "timeout", userSubmittedPage: "https://www.reddit.com/user/bot/submitted/"})
            assert.ok(Date.now() - started >= 190)
            // a plain buffer gets sniffed as a png
            assert.deepEqual(form(calls(r, "/api/media/asset.json")[0]!), {filepath: "image.png", mimetype: "image/png"})

            socket = failed.url
            await assert.rejects(snooper.post.image("test", {title: "t", image: {data: PNG, filename: "x.png"}}), (err) => err instanceof SnooperError && /websocket said failed/.test(err.message))
            await assert.rejects(snooper.post.image("test", {title: "t", image: Buffer.from("not an image")}), /png, jpeg and gif/)
        })

        it("says why s3 turned an upload down", async () => {
            const s3 = await mockServer(() => ({status: 400, body: "<Error><Code>EntityTooLarge</Code><Message>Your proposed upload exceeds the maximum allowed size</Message></Error>"}))
            extra.push(s3)
            const r = await postingReddit(() => ({body: {args: {action: `//${new URL(s3.url).host}/b`, fields: [{name: "key", value: "k"}]}, asset: {asset_id: "k"}}}))

            await assert.rejects(botSnooper(r).post.image("test", {title: "huge", image: PNG}), (err) => {
                assert.ok(err instanceof ApiError)
                assert.equal(err.status, 400)
                assert.match(err.message, /EntityTooLarge: Your proposed upload exceeds/)
                return true
            })
            assert.equal(calls(r, "/api/submit").length, 0)
        })

        it("makes galleries out of uploaded assets", async () => {
            const s3 = await mockServer(() => ({status: 201, body: ""}))
            extra.push(s3)
            let lease = 0
            const r = await postingReddit((req) => {
                if (req.url.pathname === "/api/media/asset.json") {
                    lease++
                    return {body: {args: {action: `//${new URL(s3.url).host}/b`, fields: [{name: "key", value: `k${lease}`}]}, asset: {asset_id: `asset${lease}`}}}
                }
                return {body: {json: {errors: [], data: {id: "t3_ga11", url: "https://www.reddit.com/gallery/ga11"}}}}
            })

            const post = await botSnooper(r).post.gallery("test", {
                title:   "screenshots",
                flairId: "f",
                images:  [{image: PNG, caption: "the menu", outboundUrl: "https://example.com"}, PNG]
            })
            assert.deepEqual(post, {pending: false, id: "ga11", name: "t3_ga11", url: "https://www.reddit.com/gallery/ga11", permalink: "/comments/ga11/"})
            assert.equal(s3.requests.length, 2)

            const req = calls(r, "/api/submit_gallery_post.json")[0]!
            assert.match(req.headers["content-type"]!, /application\/json/)
            const body = JSON.parse(req.body)
            assert.deepEqual(body.items, [
                {media_id: "asset1", caption: "the menu", outbound_url: "https://example.com"},
                {media_id: "asset2", caption: "", outbound_url: ""}
            ])
            assert.equal(body.sr, "test")
            assert.equal(body.title, "screenshots")
            assert.equal(body.flair_id, "f")
            assert.equal(body.api_type, "json")
        })

        it("crossposts, borrowing the original title when there isn't one", async () => {
            const r = await postingReddit((req) => req.url.pathname === "/api/info"
                ? {body: {kind: "Listing", data: {after: null, before: null, children: [thing("t3", 12345)]}}}
                : submitted("x9", "japanese"))
            const snooper = botSnooper(r)

            await snooper.post.crosspost("japanese", {post: "t3_9ix"})
            const sent = form(calls(r, "/api/submit")[0]!)
            assert.equal(sent.kind, "crosspost")
            assert.equal(sent.crosspost_fullname, "t3_9ix")
            assert.equal(sent.title, "post 12345")
            assert.equal(calls(r, "/api/info")[0]!.url.searchParams.get("id"), "t3_9ix")

            await snooper.post.crosspost("japanese", {post: "t3_9ix", title: "my own title"})
            assert.equal(form(calls(r, "/api/submit")[1]!).title, "my own title")
            assert.equal(calls(r, "/api/info").length, 1)
        })

        it("checks what it can before asking reddit anything", async () => {
            const r = await postingReddit(() => submitted("ok"))
            const post = botSnooper(r).post
            const problem = (code: string) => (err: unknown) => err instanceof ValidationError && err.problems.some((p) => p.code === code)

            await assert.rejects(post.text("test", {title: "x".repeat(301)}), problem("TITLE_TOO_LONG"))
            await assert.rejects(post.text("test", {title: "   "}), problem("TITLE_REQUIRED"))
            await assert.rejects(post.link("test", {title: "t", url: "javascript:alert(1)"}), problem("BAD_URL"))
            await assert.rejects(post.text("pics+gifs", {title: "t"}), problem("BAD_SUBREDDIT"))
            await assert.rejects(post.gallery("test", {title: "t", images: Array(21).fill(PNG)}), problem("TOO_MANY_IMAGES"))
            await assert.rejects(post.gallery("test", {title: "t", images: []}), problem("TOO_FEW_IMAGES"))
            await assert.rejects(post.reply("t3_abc", ""), problem("BODY_REQUIRED"))
            await assert.rejects(post.reply("t3_abc", "x".repeat(10_001)), problem("BODY_TOO_LONG"))
            assert.equal(r.www.requests.length + r.oauth.requests.length, 0) // not even a token

            // reddit counts characters, not bytes: 300 kanji fit
            await post.text("test", {title: "漢".repeat(300)})
            await post.text("test", {title: "😀".repeat(300)})
            assert.equal(calls(r, "/api/submit").length, 2)
        })

        it("doesn't retry a post after a 5xx (it might have gone through)", async () => {
            const r = await postingReddit(() => ({status: 502, body: "<html>bad gateway</html>"}))
            await assert.rejects(botSnooper(r).post.text("test", {title: "once"}), (err) => err instanceof ApiError && err.status === 502)
            assert.equal(calls(r, "/api/submit").length, 1)
        })
    })

    describe("comments", () => {
        it("replies, edits and deletes", async () => {
            const r = await postingReddit((req) => {
                if (req.url.pathname === "/api/del") return {body: {}}
                const kind = form(req).thing_id!.startsWith("t3_") && req.url.pathname === "/api/editusertext" ? "t3" : "t1"
                return {body: {json: {errors: [], data: {things: [thing(kind, 777)]}}}}
            })
            const post = botSnooper(r).post
            const target = thing("t3", 1) as unknown as Post

            const comment: Comment = await post.reply(target, "thanks for trying it")
            assert.equal(comment.kind, "t1")
            assert.deepEqual(form(calls(r, "/api/comment")[0]!), {api_type: "json", thing_id: "t3_1", text: "thanks for trying it"})

            const edited: Comment = await post.edit(comment, "thanks for trying it!")
            assert.equal(edited.kind, "t1")
            const editedPost: Post = await post.edit("t3_1", "new body")
            assert.equal(editedPost.kind, "t3")
            assert.deepEqual(form(calls(r, "/api/editusertext")[0]!), {api_type: "json", thing_id: comment.data.name, text: "thanks for trying it!"})

            await post.delete(comment)
            assert.deepEqual(form(calls(r, "/api/del")[0]!), {id: comment.data.name})

            // @ts-expect-error not a post or comment
            await assert.rejects(post.delete("t5_2qh1i"), TypeError)
        })
    })

    describe("errors", () => {
        it("turns reddit's json.errors into RedditErrors with a code", async () => {
            const cases: [string, string, string][] = [
                ["SUBREDDIT_NOTALLOWED", "you aren't allowed to post there.", "sr"],
                ["SUBREDDIT_NOEXIST", "that subreddit doesn't exist", "sr"],
                ["NO_SELFS", "that subreddit doesn't allow text posts", "sr"],
                ["NO_LINKS", "that subreddit only allows text posts", "sr"],
                ["BAD_URL", "you should check that url", "url"],
                ["ALREADY_SUB", "that link has already been submitted", "url"],
                ["SUBMIT_VALIDATION_FLAIR_REQUIRED", "Your post must contain post flair.", "flair"],
                ["TOO_LONG", "this is too long (max: 300)", "title"]
            ]
            let reply = 0
            const r = await postingReddit(() => said(cases[reply++]!))
            const post = botSnooper(r).post

            for (const [code, message, field] of cases) {
                await assert.rejects(post.link("test", {title: "t", url: "https://example.com"}), (err) => {
                    assert.ok(err instanceof RedditError, `${code} should be a RedditError`)
                    assert.ok(err instanceof ApiError)
                    assert.equal(err.code, code)
                    assert.equal(err.field, field)
                    assert.ok(err.message.includes(message))
                    return true
                })
            }
        })

        it("turns RATELIMIT into a RateLimitError with how long to wait", async () => {
            const replies = [
                said(["RATELIMIT", "you are doing that too much. try again in 9 minutes.", "ratelimit"]),
                said(["RATELIMIT", "Looks like you've been doing that a lot. Take a break for 5 minutes before trying again.", "ratelimit"]),
                {body: {json: {ratelimit: 12.5, errors: [["RATELIMIT", "you are doing that too much. try again in 12 seconds.", "ratelimit"]]}}},
                {status: 429, body: {json: {errors: [["RATELIMIT", "you are doing that too much. try again in 1 hour.", "ratelimit"]]}}}
            ]
            let reply = 0
            const r = await postingReddit(() => replies[reply++])
            const post = botSnooper(r).post

            for (const wait of [540_000, 300_000, 12_500, 3_600_000]) {
                await assert.rejects(post.text("test", {title: "t"}), (err) => err instanceof RateLimitError && err.retryAfterMs === wait)
            }
            assert.equal(calls(r, "/api/submit").length, 4) // the 429 wasn't retried either

            assert.equal(parseRateLimitWait("try again in 30 seconds."), 30_000)
            assert.equal(parseRateLimitWait("try again in a minute."), 60_000)
            assert.equal(parseRateLimitWait("no idea"), null)
        })

        it("waits RATELIMIT out with retryRateLimitedActions", async () => {
            const r = await postingReddit((req, n) => n === 1
                ? said(["RATELIMIT", "you are doing that too much. try again in 1 second.", "ratelimit"])
                : submitted("w8"))
            const started = Date.now()
            const post = await botSnooper(r, {retryRateLimitedActions: true}).post.text("test", {title: "patient"})
            assert.equal(post.id, "w8")
            assert.ok(Date.now() - started >= 950)
            assert.equal(calls(r, "/api/submit").length, 2)
        })
    })

    describe("checks", () => {
        const requirements: Partial<PostRequirements> = {
            is_flair_required:         true,
            title_required_strings:    ["[app]", "[resource]"],
            title_blacklisted_strings: ["free download"],
            title_text_min_length:     10,
            body_restriction_policy:   "required",
            body_text_min_length:      20,
            body_blacklisted_strings:  ["discord.gg"],
            link_restriction_policy:   "whitelist",
            domain_whitelist:          ["apps.apple.com", "play.google.com"],
            gallery_min_items:         3
        }

        it("reads a sub's post requirements, flair and rules", async () => {
            const r = await postingReddit((req) => {
                if (req.url.pathname === "/api/v1/LearnJapanese/post_requirements") return {body: requirements}
                if (req.url.pathname === "/r/LearnJapanese/api/link_flair_v2") return {body: [{id: "f1", text: "Resources", text_editable: false, mod_only: false, type: "text"}]}
                if (req.url.pathname === "/r/LearnJapanese/about/rules") return {body: {rules: [{short_name: "No self promotion", description: "unless...", kind: "link", priority: 0}], site_rules: []}}
                return null
            })
            const post = botSnooper(r).post

            assert.equal((await post.requirements("LearnJapanese")).is_flair_required, true)
            assert.deepEqual((await post.flair("r/LearnJapanese")).map((flair) => flair.id), ["f1"])
            assert.equal((await post.rules("LearnJapanese"))[0]!.short_name, "No self promotion")

            const bad = await post.check("LearnJapanese", {title: "free download", text: "join discord.gg/x"})
            assert.equal(bad.ok, false)
            assert.deepEqual(bad.problems.map((p) => p.code).sort(), [
                "BODY_HAS_BANNED_STRING", "BODY_TOO_SHORT", "FLAIR_REQUIRED", "TITLE_HAS_BANNED_STRING", "TITLE_MISSING_REQUIRED_STRING"
            ])
            const good = await post.check("LearnJapanese", {title: "[App] a kanji compound game", text: "it groups words by shared kanji", flairId: "f1"})
            assert.deepEqual(good.problems, [])
            assert.equal(good.ok, true)
        })

        it("checks links, galleries, title length and title only subs", () => {
            const codes = (draft: Parameters<typeof checkDraft>[0], req: Partial<PostRequirements> = requirements) => checkDraft(draft, req).map((p) => p.code)

            assert.deepEqual(codes({title: "[app] dango chains", url: "https://www.apps.apple.com/app/x", flairId: "f"}), [])
            assert.deepEqual(codes({title: "[app] dango chains", url: "https://example.com", flairId: "f"}), ["DOMAIN_NOT_ALLOWED"])
            assert.deepEqual(codes({title: "[app] dango chains", url: "https://spam.example.com"}, {link_restriction_policy: "blacklist", domain_blacklist: ["example.com"]}), ["DOMAIN_NOT_ALLOWED"])
            assert.deepEqual(codes({title: "[app] screenshots", images: 2, flairId: "f"}), ["TOO_FEW_IMAGES"])
            assert.deepEqual(codes({title: "[app] one screenshot", images: 1, flairId: "f"}), []) // an image post isn't a gallery
            assert.deepEqual(codes({title: "a title", text: "some text"}, {body_restriction_policy: "notAllowed"}), ["BODY_NOT_ALLOWED"])
            assert.deepEqual(codes({title: "a".repeat(51)}, {title_text_max_length: 50}), ["TITLE_TOO_LONG"])
            assert.deepEqual(codes({title: "a".repeat(301)}, {title_text_max_length: 500}), ["TITLE_TOO_LONG"]) // reddit's 300 still wins
        })
    })
})
