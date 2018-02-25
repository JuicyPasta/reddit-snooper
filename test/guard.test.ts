// the guard every write goes through: caps, gaps, cooldowns, one reply per thread, no repeats, and disclosure
import assert from "node:assert/strict"
import {mkdtemp, readFile, rm, stat, writeFile} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {afterEach, beforeEach, describe, it} from "node:test"
import {Guard, isOwnLink, linksIn, similarity, SnooperError, type Policy} from "../src/index.ts"

let home = ""

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "snooper-guard-"))
})

afterEach(async () => {
    await rm(home, {recursive: true, force: true})
})

const OWN = ["jetcalm.app", "apps.apple.com/app/id6838153728"]
const HOUR = 3_600_000
const now = Date.parse("2026-12-06T18:00:00Z")

function guard(policy: Partial<Policy> = {}) {
    return new Guard({ownLinks: OWN, ...policy}, join(home, "ledger.jsonl"))
}

describe("links", () => {
    it("finds bare and markdown links, without trailing punctuation", () => {
        assert.deepEqual(linksIn("try [Jetcalm](https://jetcalm.app/flight?id=1). or jetcalm.app, or https://apps.apple.com/us/app/jetcalm/id6838153728?pt=1"), [
            "https://jetcalm.app/flight?id=1",
            "jetcalm.app",
            "https://apps.apple.com/us/app/jetcalm/id6838153728?pt=1"
        ])
    })

    it("knows your own domains, subdomains and store listings", () => {
        assert.ok(isOwnLink("https://www.jetcalm.app/x", OWN))
        assert.ok(isOwnLink("blog.jetcalm.app", OWN))
        assert.ok(!isOwnLink("notjetcalm.app", OWN))
        assert.ok(isOwnLink("https://apps.apple.com/us/app/jetcalm-turbulence/id6838153728?pt=126820905&ct=reddit", OWN))
        assert.ok(!isOwnLink("https://apps.apple.com/us/app/other/id1234567", OWN))
        assert.ok(!isOwnLink("https://turbli.com", OWN))
    })

    it("measures how alike two texts are, ignoring links and markdown", () => {
        assert.equal(similarity("I made **Jetcalm** for this exact thing: https://jetcalm.app", "i made jetcalm for this exact thing"), 1)
        assert.ok(similarity("I made Jetcalm for this, it reads the turbulence forecast for your route", "Flights over the Rockies in winter are usually bumpier, it's the jet stream") < 0.1)
    })
})

describe("guard", () => {
    it("wants your own links disclosed", async () => {
        const g = guard()
        const hidden = await g.check({action: "reply", subreddit: "fearofflying", parent: "t3_a", text: "Jetcalm does this, jetcalm.app"}, now)
        assert.equal(hidden.ok, false)
        assert.match(hidden.problems[0]!, /without saying it's yours/)

        for (const text of ["I made Jetcalm for this: jetcalm.app", "dev here, jetcalm.app", "Full disclosure, it's mine: https://jetcalm.app", "my app does it https://apps.apple.com/us/app/x/id6838153728"]) {
            assert.deepEqual((await g.check({action: "reply", subreddit: "fearofflying", parent: "t3_a", text}, now)).problems, [], text)
        }
        // other people's links are fine either way
        assert.ok((await g.check({action: "reply", parent: "t3_a", text: "turbli.com is decent"}, now)).ok)
    })

    it("caps writes a day, counting only ones that went out", async () => {
        const g = guard({maxPerDay: 3, minGapMinutes: 0, subredditCooldownHours: 0, onePerThread: false})
        for (let i = 0; i < 3; i++) await g.record({action: "reply", parent: `t1_${i}`, text: `reply number ${i} about something different ${"x".repeat(i)}`, live: true, ok: true}, now - (5 - i) * HOUR)
        await g.record({action: "reply", parent: "t1_x", text: "dry", live: false, ok: true}, now - HOUR)
        await g.record({action: "reply", parent: "t1_y", text: "failed", live: true, ok: false}, now - HOUR)
        await g.record({action: "delete", target: "t1_z", live: true, ok: true}, now - HOUR)

        const verdict = await g.check({action: "reply", parent: "t1_new", text: "a brand new thought"}, now)
        assert.equal(verdict.ok, false)
        assert.match(verdict.problems.join(), /already 3 writes in the last 24 h.*opens in 19 h/)
        assert.ok((await g.check({action: "reply", parent: "t1_new", text: "a brand new thought"}, now + 19 * HOUR + 1)).ok)
    })

    it("keeps a gap between writes", async () => {
        const g = guard({minGapMinutes: 5})
        await g.record({action: "reply", subreddit: "a", parent: "t1_a", text: "one", live: true, ok: true}, now - 2 * 60_000)
        const verdict = await g.check({action: "reply", subreddit: "b", parent: "t1_b", text: "two different"}, now)
        assert.match(verdict.problems.join(), /last write was 2 min ago, wait 3 min/)
    })

    it("one top level post or reply per subreddit a day, and one top level reply per thread", async () => {
        const g = guard({minGapMinutes: 0})
        await g.record({action: "reply", subreddit: "fearofflying", parent: "t3_p1", post: "t3_p1", text: "first", live: true, ok: true}, now - 3 * HOUR)

        const sameSub = await g.check({action: "reply", subreddit: "FearOfFlying", parent: "t3_p2", text: "second thread"}, now)
        assert.match(sameSub.problems.join(), /already posted in r\/FearOfFlying 3 h ago, wait 21 h/)

        const sameThread = await g.check({action: "reply", subreddit: "fearofflying", parent: "t3_p1", text: "again"}, now + 25 * HOUR)
        assert.match(sameThread.problems.join(), /already replied to t3_p1 at the top level/)

        // answering a comment under it is fine, and doesn't count as a new top level reply
        assert.ok((await g.check({action: "reply", subreddit: "fearofflying", parent: "t1_c", post: "t3_p1", text: "thanks for asking"}, now)).ok)
        assert.ok((await g.check({action: "submit", subreddit: "flying", title: "a post", text: "body"}, now)).ok)
    })

    it("won't send the same text twice, but edits and deletes can", async () => {
        const g = guard({minGapMinutes: 0, subredditCooldownHours: 0})
        const text = "I made Jetcalm for this, it shows the turbulence forecast along your route so you know what's coming"
        await g.record({action: "reply", subreddit: "fearofflying", parent: "t3_a", text, live: true, ok: true, result: {url: "https://www.reddit.com/r/fearofflying/comments/a/_/c/"}}, now - 24 * HOUR)

        const again = await g.check({action: "reply", subreddit: "flying", parent: "t3_b", text: text.replace("coming", "coming!")}, now)
        assert.match(again.problems.join(), /\d+% the same as what went to r\/fearofflying on 2026-12-05 \(https:\/\/www\.reddit\.com/)
        assert.ok((await g.check({action: "edit", target: "t1_c", text}, now)).ok)
        assert.ok((await g.check({action: "delete", target: "t1_c"}, now)).ok)
        assert.ok((await g.check({action: "reply", subreddit: "flying", parent: "t3_b", text}, now + 61 * 24 * HOUR)).ok)
    })

    it("blocked and allowed subreddits", async () => {
        const blocked = guard({blockedSubreddits: ["r/AskNYC"]})
        assert.match((await blocked.check({action: "submit", subreddit: "asknyc", title: "hi"}, now)).problems.join(), /blocked list/)
        const allowed = guard({allowedSubreddits: ["fearofflying"]})
        assert.match((await allowed.check({action: "submit", subreddit: "flying", title: "hi"}, now)).problems.join(), /isn't on the allowed list/)
        assert.ok((await allowed.check({action: "submit", subreddit: "FearOfFlying", title: "hi"}, now)).ok)
    })

    it("keeps the ledger private and survives a half written line", async () => {
        const g = guard()
        await g.record({action: "reply", parent: "t3_a", text: "hi", live: true, ok: true}, now)
        assert.equal((await stat(g.ledgerPath)).mode & 0o777, 0o600)
        await writeFile(g.ledgerPath, (await readFile(g.ledgerPath, "utf8")) + '{"action": "rep', {flag: "w"})
        assert.equal((await g.entries()).length, 1)
        assert.equal((await g.entries())[0]!.at, "2026-12-06T18:00:00.000Z")
    })

    it("loads policy.json over the defaults, and says when it's broken", async () => {
        await writeFile(join(home, "policy.json"), JSON.stringify({maxPerDay: 2, ownLinks: ["solei.app"]}))
        const g = await Guard.load(home)
        assert.equal(g.policy.maxPerDay, 2)
        assert.equal(g.policy.minGapMinutes, 5)
        assert.deepEqual(g.policy.ownLinks, ["solei.app"])
        assert.equal(g.ledgerPath, join(home, "ledger.jsonl"))

        await writeFile(join(home, "policy.json"), "{nope")
        await assert.rejects(Guard.load(home), SnooperError)
        assert.throws(() => new Guard({disclosure: "("}, "x"), /disclosure isn't a valid regex/)
    })
})
