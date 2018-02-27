// finding people who ask for something: scoring real kinds of titles, and the search loop around it
import assert from "node:assert/strict"
import {describe, it} from "node:test"
import {findRequests, requestIntent, type Post, type PostSource} from "../src/index.ts"

describe("requestIntent", () => {
    const asks: [string, string, string[]][] = [
        ["Is there an app that tells you how bumpy your flight will be?", "", ["turbulence", "bumpy"]],
        ["Is there a turbulence forecast app that's actually accurate?", "", ["turbulence"]],
        ["Any good apps for tracking injection sites?", "I keep forgetting which side I did", ["injection site", "injection sites"]],
        ["Looking for a UV index app with tanning times", "", ["uv index"]],
        ["What do you all use to track your shots?", "", ["shots"]],
        ["App for logging Zepbound doses?", "", ["zepbound"]],
        ["Best free UV app?", "", ["uv"]],
        ["Recommendations for a reading app with furigana", "", ["furigana"]],
        ["Where can I study late at night in Manhattan?", "Any coffee shops open late? Need somewhere after 10pm", ["open late", "late at night"]],
        ["Alternative to Shotsy?", "Looking for something without a subscription", ["shotsy"]],
        // worded like three real asks the first version missed (2026-12-06): a long run of adjectives, a slash, "anyone can suggest"
        ["Shot and weight tracking APPs.", "New to this. Are there any good free or cheaply priced apps you recommend? Not paying for a subscription.", ["app", "apps"]],
        ["Best free/cheap apps for meds and food logging?", "Quit my last program and want to keep logging.", ["app", "apps"]],
        ["Apps and tips for a beginner", "Started yesterday, wondering if anyone can suggest apps (free ones) that help.", ["app", "apps"]]
    ]

    for (const [title, text, terms] of asks) {
        it(`counts "${title}" as a request`, () => {
            const match = requestIntent(title, text, terms)
            assert.ok(match.score >= 4, `scored ${match.score}: ${JSON.stringify(match)}`)
            assert.ok(match.terms.length > 0)
        })
    }

    const notAsks: [string, string, string[]][] = [
        ["Turbulence on my flight today was awful", "Never flying again lol", ["turbulence"]],
        ["I made an app that forecasts turbulence", "Here it is", ["turbulence"]],
        ["Week 6 on Zepbound, down 12 lbs", "Feeling great", ["zepbound"]],
        ["Is there an app for this?", "about cooking", ["turbulence"]], // a request, but not about the terms
        ["Any updates on the app?", "No release in months", ["app"]],
        ["Is there a way to sync my app data?", "Lost a week of logs", ["app"]],
        ["I'd recommend the app to anyone", "Been using it for a year", ["app"]]
    ]

    for (const [title, text, terms] of notAsks) {
        it(`doesn't count "${title}"`, () => {
            assert.equal(requestIntent(title, text, terms).score, 0)
        })
    }

    it("scores the title above the text, and a title question above a statement", () => {
        const inTitle = requestIntent("Is there an app for turbulence?", "", ["turbulence"])
        const inText = requestIntent("Flying tomorrow", "Is there an app for turbulence", ["turbulence"])
        assert.ok(inTitle.score > inText.score)
        assert.deepEqual(inTitle.phrases.includes("is there an app"), true)
    })

    it("needs no terms to find requests at all", () => {
        assert.ok(requestIntent("Is there an app that does this?", "", []).score >= 4)
    })
})

function post(id: string, title: string, ageDays: number, extra: Record<string, unknown> = {}): Post {
    return {kind: "t3", data: {id, name: `t3_${id}`, subreddit: "fearofflying", title, author: "asker", created_utc: Date.now() / 1000 - ageDays * 86_400, selftext: "", num_comments: 3, ...extra}} as unknown as Post
}

describe("findRequests", () => {
    it("searches each subreddit for each term, dedupes, drops closed threads and you, and sorts by score", async () => {
        const calls: string[] = []
        const source: PostSource = {
            name: "archive",
            async searchPosts(subreddit, term) {
                calls.push(`${subreddit}:${term}`)
                if (subreddit === "broken") throw new Error("timeout")
                return [
                    post("a", "Is there an app that predicts turbulence?", 2),
                    post("b", "Any turbulence app recommendations?", 1),
                    post("c", "Is there an app for turbulence?", 1, {locked: true}),
                    post("d", "Is there an app for turbulence?", 1, {author: "JetcalmDev"}),
                    post("e", "Turbulence was rough today", 1),
                    post("f", "Is there an app that predicts turbulence?", 200)
                ]
            }
        }
        const found = await findRequests(source, {subreddits: ["fearofflying", "broken"], terms: ["turbulence", "bumpy"], excludeAuthors: ["u/jetcalmdev"]})

        assert.deepEqual(calls, ["fearofflying:turbulence", "fearofflying:bumpy", "broken:turbulence", "broken:bumpy"])
        assert.deepEqual(found.candidates.map((c) => c.id), ["b", "a"])
        assert.ok(found.candidates.every((c) => c.open && c.terms.includes("turbulence")))
        assert.equal(found.errors.length, 2)
        assert.equal(found.errors[0]!.error, "timeout")

        const all = await findRequests(source, {subreddits: ["fearofflying"], terms: ["turbulence"], includeClosed: true})
        assert.deepEqual(all.candidates.map((c) => c.id).sort(), ["a", "b", "c", "d", "f"])
        assert.equal(all.candidates.find((c) => c.id === "f")!.open, false)
    })

    it("reads each subreddit's window once when the source can scan", async () => {
        const calls: string[] = []
        const source: PostSource = {
            name:        "archive",
            searchPosts: async () => assert.fail("shouldn't search per term"),
            async scan(subreddit, since, max) {
                calls.push(`${subreddit}:${max}`)
                assert.ok(Date.now() - since.getTime() > 6 * 86_400_000)
                return [post("a", "Is there an app that predicts turbulence?", 2), post("e", "Turbulence was rough today", 1)]
            }
        }
        const found = await findRequests(source, {subreddits: ["fearofflying", "flying"], terms: ["turbulence"], since: "7d", maxScan: 500})
        assert.deepEqual(calls, ["fearofflying:500", "flying:500"])
        assert.deepEqual(found.searched, [{subreddit: "fearofflying", term: "*", found: 2}, {subreddit: "flying", term: "*", found: 2}])
        assert.deepEqual(found.candidates.map((c) => c.id), ["a"])
    })

    it("says when a subreddit had more than it read, and how far back it got", async () => {
        const source: PostSource = {
            name:        "archive",
            searchPosts: async () => [],
            scan:        async (_subreddit, _since, max) => [post("a", "Is there an app that predicts turbulence?", 2), post("b", "Turbulence today", 9)].slice(0, max)
        }
        const found = await findRequests(source, {subreddits: ["fearofflying"], terms: ["turbulence"], since: "30d", maxScan: 2})
        assert.equal(found.searched[0]!.capped, true)
        assert.equal(found.searched[0]!.oldest!.slice(0, 10), new Date(Date.now() - 9 * 86_400_000).toISOString().slice(0, 10))
        const roomy = await findRequests(source, {subreddits: ["fearofflying"], terms: ["turbulence"], since: "30d", maxScan: 50})
        assert.equal(roomy.searched[0]!.capped, undefined)
    })
})
