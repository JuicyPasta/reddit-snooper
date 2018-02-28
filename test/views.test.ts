// the compact views agents read, and reading every kind of reddit link
import assert from "node:assert/strict"
import {describe, it} from "node:test"
import {commentView, flattenComments, listText, parseRef, postView, threadText} from "../src/index.ts"

describe("parseRef", () => {
    it("reads fullnames, ids and every kind of link", () => {
        assert.deepEqual(parseRef("t3_ABC123"), {post: "abc123"})
        assert.deepEqual(parseRef("t1_xyz9"), {comment: "xyz9"})
        assert.deepEqual(parseRef(" 1oug31u "), {post: "1oug31u"})
        assert.deepEqual(parseRef("https://www.reddit.com/r/redditdev/comments/1oug31u/reddit_api_access_changes/"), {post: "1oug31u", subreddit: "redditdev"})
        assert.deepEqual(parseRef("https://old.reddit.com/r/fearofflying/comments/abc12/some_title/def34/?context=3"), {post: "abc12", subreddit: "fearofflying", comment: "def34"})
        assert.deepEqual(parseRef("https://www.reddit.com/comments/abc12"), {post: "abc12"})
        assert.deepEqual(parseRef("/r/x/comments/abc12/"), {post: "abc12", subreddit: "x"})
        assert.deepEqual(parseRef("https://redd.it/abc12"), {post: "abc12"})
        assert.deepEqual(parseRef("https://www.reddit.com/r/fearofflying/s/AbCdE12345"), {subreddit: "fearofflying", short: "/r/fearofflying/s/AbCdE12345"})
        assert.throws(() => parseRef("https://example.com/hello"), TypeError)
        assert.throws(() => parseRef("not a link at all"), TypeError)
    })
})

const longText = "x".repeat(5000)

describe("views", () => {
    it("flattens a post to what's worth reading", () => {
        const view = postView({kind: "t3", data: {
            id: "abc", name: "t3_abc", subreddit: "fearofflying", title: "Is there an app for turbulence?", author: "op",
            created_utc: 1_790_000_000, score: 12, num_comments: 4, permalink: "/r/fearofflying/comments/abc/is_there/",
            is_self: true, url: "https://www.reddit.com/r/fearofflying/comments/abc/is_there/", selftext: longText, locked: true, link_flair_text: "Question"
        }} as never, {maxText: 100})

        assert.equal(view.url, "https://www.reddit.com/r/fearofflying/comments/abc/is_there/")
        assert.equal(view.created, "2026-09-21T14:13:20Z")
        assert.equal(view.text, "x".repeat(100) + " …")
        assert.equal(view.textChars, 5000)
        assert.equal(view.flair, "Question")
        assert.equal(view.locked, true)
        assert.equal(view.link, undefined)
        assert.equal(view.removed, undefined)

        const link = postView({id: "l1", subreddit: "x", title: "t", author: "a", created_utc: 1, is_self: false, url: "https://jetcalm.app", selftext: "", removed_by_category: "moderator"} as never)
        assert.equal(link.link, "https://jetcalm.app")
        assert.equal(link.url, "https://www.reddit.com/r/x/comments/l1/")
        assert.equal(link.removed, true)
        assert.equal(link.score, null)
    })

    it("flattens comments, building the url when there's no permalink", () => {
        const view = commentView({id: "c1", link_id: "t3_abc", parent_id: "t3_abc", subreddit: "x", author: "mod1", created_utc: 1, score: 3, body: "hello", distinguished: "moderator", is_submitter: true} as never)
        assert.equal(view.url, "https://www.reddit.com/r/x/comments/abc/_/c1/")
        assert.equal(view.name, "t1_c1")
        assert.equal(view.mod, true)
        assert.equal(view.submitter, true)
    })

    const c = (id: string, replies: unknown[] = []) => ({kind: "t1", data: {id, link_id: "t3_p", parent_id: "t3_p", subreddit: "x", author: id, created_utc: 1, body: `comment ${id}`, replies: replies.length ? {kind: "Listing", data: {children: replies}} : ""}})
    const tree = [c("a", [c("a1", [c("a11")]), c("a2")]), c("b"), {kind: "more", data: {count: 7, children: ["z"]}}]

    it("walks a comment tree depth first and counts what it leaves out", () => {
        const all = flattenComments(tree)
        assert.deepEqual(all.comments.map((x) => `${x.id}@${x.depth}`), ["a@0", "a1@1", "a11@2", "a2@1", "b@0"])
        assert.equal(all.notShown, 7)

        const top = flattenComments(tree, {maxDepth: 0})
        assert.deepEqual(top.comments.map((x) => x.id), ["a", "b"])
        assert.equal(top.notShown, 7 + 3)

        const two = flattenComments(tree, {maxComments: 2})
        assert.deepEqual(two.comments.map((x) => x.id), ["a", "a1"])
        assert.equal(two.notShown, 1 + 1 + 1 + 7) // a11, a2, b, the more
    })

    it("writes threads and lists as plain text", () => {
        const post = postView({id: "p", subreddit: "x", title: "the title", author: "op", created_utc: 1, score: 1, num_comments: 2, is_self: true, selftext: "body"} as never)
        const flat = flattenComments([c("a", [{...c("a1"), data: {...c("a1").data, is_submitter: true}}])])
        const text = threadText({post, ...flat, source: "archive"})
        assert.match(text, /^r\/x · u\/op/)
        assert.match(text, /\n- u\/a · \? · 1970-01-01 · t1_a\n  comment a\n/)
        assert.match(text, /\n  - u\/a1 \(OP\)/)
        assert.match(listText([post]), /the title\nhttps:\/\/www\.reddit\.com\/r\/x\/comments\/p\/\nbody/)
    })

    it("calls a post archived once it's over 180 days old, whatever the archive's copy says", () => {
        const at = (days: number) => postView({id: "p", subreddit: "x", title: "t", author: "a", created_utc: Date.now() / 1000 - days * 86_400, archived: false, is_self: true, selftext: ""} as never)
        assert.equal(at(179).archived, undefined)
        assert.equal(at(181).archived, true)
        assert.match(listText([at(181)]), /^r\/x · .* comments · ARCHIVED\n/)
        const thread = threadText({post: at(181), comments: [], notShown: 0, source: "archive", note: "the archive's copy: a lock or removal after that doesn't show here"})
        assert.match(thread, /· ARCHIVED\n\(the archive's copy: a lock or removal after that doesn't show here\)\nt\n/)
    })
})
