// finding people who ask for something: scoring real kinds of titles, and the search loop around it
import assert from "node:assert/strict"
import {describe, it} from "node:test"
import {findRequests, requestIntent, type FindProgress, type Post, type PostSource} from "../src/index.ts"
import {termRegex} from "../src/find.ts"

describe("termRegex", () => {
    it("takes a plural on the last word, since people ask for apps", () => {
        // --terms app missed "Apps and tips for a newbie" (r/WegovyWeightLoss, 2026-12-06)
        const found: [string, string][] = [["app", "Apps and tips for a newbie"], ["app", "any good apps?"], ["uv index", "UV-indexes this week"],
            ["coffee shop", "coffee shops open late"], ["turbulence forecast", "are turbulence forecasts any good"], ["app", "an app."]]
        for (const [term, text] of found) assert.ok(termRegex(term).test(text), `${term} in ${text}`)
    })

    it("still wants whole words", () => {
        const missed: [string, string][] = [["app", "the application form"], ["app", "an apple a day"], ["app", "appsflyer sdk"], ["uv", "uvula"]]
        for (const [term, text] of missed) assert.ok(!termRegex(term).test(text), `${term} in ${text}`)
    })

    it("finds japanese terms inside a sentence, where words have no spaces between them", () => {
        assert.ok(termRegex("ふりがな").test("ふりがなの読み方がわからない"))
        assert.ok(termRegex("漢字").test("Best app for 漢字の練習?"))
        assert.ok(!termRegex("漢字").test("kanji only"))
    })
})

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
        ["Where can I find a quiet cafe to work from after 9pm?", "", ["cafe"]],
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

describe("requestIntent on real posts", () => {
    // what a research run on 2026-12-06 got wrong (its tool notes 14 to 21), with the terms it searched with:
    // broad ones, so a term alone proves nothing. titles and texts as posted; "[…]" marks paragraphs left out
    const FOOD = ["app", "apps", "tracker", "tracking", "track", "calorie", "calories", "macro", "macros", "photo", "picture", "scan", "myfitnesspal", "mfp", "lose it", "cronometer", "macrofactor", "cal ai", "log"]
    const JAPANESE = ["app", "apps", "reading", "read", "graded reader", "news", "nhk", "furigana", "article", "articles", "game", "games", "puzzle", "vocab", "vocabulary", "kanji", "satori", "tadoku"]
    const IOSAPPS = [...FOOD, "food", "diet", "nutrition", "japanese", "learn japanese", "language", "game", "timelapse", "uv", "sun", "coffee"]
    const GAMES = ["game", "games", "puzzle", "word", "words", "word game", "japanese", "language", "vocab", "learn"]
    const PLACES = ["coffee", "cafe", "café", "coffee shop", "coffee shops", "study", "studying", "late", "open late", "late night", "laptop", "work from"]

    const realAsks: [string, string, string, readonly string[]][] = [
        // notes 17 to 19: "suggest apps", "how are you tracking" with "Any tips? Apps?", "which ones are actually good"
        ["1xomkgz", "Please suggest apps to track cals", "I have been using chatgpt so that i can tell it the amount of oil and ingredients used and get accurate results. Maybe I should have a date wise log, so I can look back? \n\nAnyways I am almost 10kgs down now, having a permanent log feels like a slippery slope but also feels like a faster way to adjust based on weekly calorie deficit. Anyways I mostly eat indian/veg diet, so please suggest according.", FOOD],
        ["1wqoshx", "For those with ADHD how are you tracking calories", "I have tried so many times and ways to track calories with apps and find it really hard. The app is cumbersome, I don’t have time and / or I honestly forget. Any tips? Apps? How do I trick myself?", FOOD],
        ["1ydufd7", "i feel like literally every day someone is putting out a new japanese learning app. which ones are actually good?", "sorry, if you’re the developer of one of these apps, i’m not interested in any self promotion or sales pitches at this time. \n\nif you go on the weekly thread or pop into r/LearnJapaneseNovice it feels like literally everyone and their mom has developed an app.  it is impossible that they are all good. for those who have tried or make it a point to try them, which ones have actually been helpful?\n\ni’m personally only interested in ones on ios but this thread can be for anything.", JAPANESE],
        ["1y1cry5", "how do you guys track when you eat out a lot", "I work a full time in office and end up eating lunch out like 3 or 4 times a week. at home im pretty dialed in with the scale but restaurant meals i basically just guess and i feel like thats where i lose the plot. do you pick something close in the app, overestimate on purpose, or just not stress it?", FOOD],
        // the title says nothing, the text asks
        ["1xz0g88", "fitting into heirloom wedding dress", "hi friends! i am new to working out and sizing down but am hoping to be able to fit into a family heirloom wedding dress with minimal to little alterations by 2028. ive been seeing good meal ideas but i see lots of people posting apps where they track their food, does anyone have good recommendations for an app that has no AI and no ads? willing to pay a few bucks if necessary! thanks!", FOOD],
        // resources, games and places count too, and "recomendations" spelled any way
        ["1xlpdy0", "Non-flashcard N5 vocab resources recomendations?", "Hello! I have been studying Japanese for quite some time now. I've learned a good amount of the N5 vocabulary just from encountering it in media. I've been trying to learn the rest that I haven't encountered via flashcards but have been struggling to learn that way. Does anyone have any recommendations for other media/resources that are good for learning N5 vocab?", JAPANESE],
        ["1wbbdkv", "ios dictionary app with anki integration?", "Hello, i'm getting an iPad soon and want to have a good (hopefully jmdict) dictionary there where i can get automatic anki flashcards. Something similar to Akebi on android i guess. Does anyone have any reccomendations? Thanks!", JAPANESE],
        ["1x4zg88", "Do you guys have any “aimless” games you recommend?", "Games where you just have fun doing nothing. Like farming, flying, anything really. No classic game structure.", GAMES],
        ["1y2tzts", "Does anyone know any games from 2010 to 2015 that are still in the app store and is still playable?", "[removed]", GAMES],
        ["1y4uumd", "Games like Forge master", "Does anyone know games in this style like forge master?   \nI don’t really care about idle would be nice but not a must have.  \nJust like the progression and forging mechanics.  \nA game with longterm progression would be nice.  \nThanks guys.", GAMES],
        ["1y5jg21", "Is there anywhere in the city I can study tomorrow", "My usual coffee shop is closed and so is my backup one and so are the libraries. I have an orgo exam on the Tuesday I get back. I just need to be somewhere from 9-2. Does anyone know bro I'm so desperate", PLACES],
        ["1xw97ds", "Do you have a coffee shop that you enjoy working from?", "What’s your favorite coffee shop to work from? I work remote and am looking to break up the long hours at home and find a place where I can get a good cup of coffee and get some work done.", PLACES],
    ]

    const realNotAsks: [string, string, string, readonly string[]][] = [
        // note 14: food questions that only had "does anyone" and a term
        ["1xrhyhf", "Hummus snacks?", "Hey! I’ve been on a serious hummus kick lately, especially with all the fun variations at the deli of my local supermarket. I’ve even started making my own so I can control the amount of oil in it! \n\nMy only issue is that I never have good, low-cal ideas for what to dip in it. I used to buy the pita chips, but once I started actually following serving sizes, I realized how few you get for way too many calories. I’ve switched to pretzels, which are slightly fewer calories but still turn what could be a healthy snack into 200+ calories (for not very filling food). \n\nI know a lot of people eat hummus with raw veggies but I’m really a raw veggie hater - I can only tolerate raw carrots with my hummus but even then, it’s not really a favorite. Does anyone have any low calorie ideas for dipping in hummus? What are your go-tos?", FOOD],
        ["1xqxdw2", "best low calorie tasting bagel??", "do you guys know any low calorie bagels that taste good? i tried the plain sola bagels once and unfortunately, i didn’t really like them…… now i feel like i’d hate every low calorie bagel. any suggestions for store bought?? thanks!!", FOOD],
        ["1x10mn1", "mashed potatoes", "does anyone have any tips on how to make mashed potatoes not dry without adding a lot of extra calories?   \nmy mom always used to add butter/ oil into the potatoes but i know how calorie dense those are so im wondering if there’s anything else i could add that wont make it taste too bad", FOOD],
        ["1wl2zx6", "What did you have for dinner tonight?", "I had salad….old reliable but for good reason 😭🥴 Only **265 calories**\n\n6g fat, 31g protein & 10g of fiber", FOOD],
        ["1y3appq", "Facebook group recommendations", "I don’t expect anyone here to be active on Facebook, but I’ve now joined two calorie deficit themed groups and found them littered with AI. I’m talking people posting entirely AI written posts or everyone suggesting using an LLM or posting AI generated pictures, and everyone who disagrees with the use gets insta banned… does anyone know any supportive groups that don’t absolutely love AI, or is reddit the only remaining platform featuring human content?", FOOD],
        ["1woq08r", "Looking for low-carb ramen recommendations", "I am unfortunately addicted to top ramen, even though I KNOW it's just \\~400 empty calories, it's just so quick and easy and tasty. Does anyone have any low cal/low carb alternatives that don't taste like cardboard? Or should I just be loading my ramen with veggies for volume?", FOOD],
        ["1y0px5v", "Eggo Zero 160 calories", "Eggo zero buttermilk waffles with 2 teaspoons of regular unsalted butter and 1 tablespoon of vermont amber maple syrup. Grand total is 280 calories, 12g of protein.\n\nThe waffles alone are 160kcal, 12g protein for two so you could cut this down quite a bit with butter/syrup subs but I just love the real stuff with my waffles.\n\nExcellent replacement for standard Eggo and oddly more protein than the protein Eggo", FOOD],
        // note 16
        ["1x9bpgr", "Does anyone have the Kimi no nawa epub", "Hi, does anyone have the Kimi no nawa epub for free, I'm looking forward to reading it on my kindle ;)", JAPANESE],
        // note 15: someone sharing what they made
        ["1xbilcf", "a free tool to find kanji by description", "I hope it helps:)", JAPANESE],
        ["1xxnzll", "Japanese Learning App with permanent free tier", "Hey everyone!\n\nI've been working on a Japanese learning app called **anuno** for a while now. The thing I wanted to do was to connect the different stages of learning completely.   \nStarting with kana, then vocabulary, practising verb forms and eventually building your own sentences, instead of having everything in separate exercises that don't really connect. For instance, example sentences will always consists of words you know plus a maximum of one unknown vocabulary so they dont only match your grammar level but also your vocabulary.  \nThe video is a quick look at some of those stages.  \nI'm now looking for around 5–10 beginners (roughly N5–N4, but complete beginners are welcome too) who'd like to try it out. If you are already at N4 you do not have to start from zero either, you can input an anki file to transfer your vocabulary knowledge and anuno will estimate your grammar level with your help.  \nIt's still in development, so I'm especially interested in honest feedback. What feels intuitive? What's confusing? And would you actually want to use something like this?  \nTesting is free, and I'm happy to give a few people a free subscription.  \nIf you're interested, just leave a comment or send me a DM. If you have any questions about the app please just comment.   \nThe contents of this app are from reliable and open source Japanese sources like parts Tatoeba and KanjiVG and open source dictionaries. Samples of all types of contents have been checked by Japanese Natives but I expect some more checks and fixes will be necessary. If you are a Japanese native and want to help audit the content please also contact me (you will receive lifetime subscriptions for other coming languages).   \nFull disclosure: I'm the developer, and there will be paid plans later.", JAPANESE],
        ["1wqyltw", "Free App for learning Kanji and Vocab", "Link: [https://kanadojo.com](https://kanadojo.com/)\n\nAs an avid Japanese learner, I always wanted there to be a simple online trainer for learning kana, kanji and vocabulary by JLPT level. The app serves as a simpler alternative to Chase Colburn's Kanji Study app, because Kanji Study was pretty complicated for me to use as a beginner and didn't have a more streamlined way of learning kanji through simple, continuous repetition and rote memorization (also, Kanji Study requires you to pay to unloc …", JAPANESE],
        ["1yaboja", "[$9.99/yr today, $29.99 tomorrow] Cornstarch AI – Instantly Decode Complex Ingredients in Food, Skincare, Supplements 🎉", "I launched **Cornstarch AI** which is a tool I built to help you instantly work out what's actually in the products you use (from protein powders to skincare creams to even cat food) via computer vision (OCR) and large language models to break it all down in real time.\n\n[…]\n\n**Problem:**  \nI built this after a bad reaction to an allergy med while traveling; its ingredients were banned in Europe. I spent hours Googling each ingredient one by one to work out what mattered, and nothing made it easy. If you've ever squinted at a label and thought, \"What even is this?\" Cornstarch is for you.\n\n**Comparison:**  \nYuka and Bobby Approved give you the same generic breakdown as everyone else, and they mostly rely on barcode databases, so you get \"product not found\" a lot. Cornstarch reads the label itself with your camera, so it works on almost any product, and it tells you what that product means for you personally, not just a generic score.\n\n**Pricing:**  \nFree: 2 scans for first-time users. Premium is unlimited with a 3 day free trial. It's $4.99 a month, $9.99 a year today, or $79.99 one-off for lifetime access. The yearly plan goes to $29.99 tomorrow, Dec 2.\n\n👉 [https://apps.apple.com/us/app/cornstarch-ai/id6743107572](https://l.meta.ai/?u=https%3A%2F%2Fapps.apple.com%2Fus%2Fapp%2Fcornstarch-ai%2Fid6743107572&h=AUDr01Jg0lGXKzpklO0g8offvQ8ffKyuxgl1yE3YlVRd5ulQS1pCu0-NeJc_TGUqjTOx1Rzzpg3mlvRdZCtXv9vmg3m3r01sGF8aQbCTtB60cMERevF8KQ)\n\n[…]\n\nWould love your thoughts or feedback. 🙏", IOSAPPS],
        ["1y8hp3n", "Unmapped - scratch map of everywhere you've been", "I created Unmapped - a scratch map of everywhere you've been. The map starts covered in fog, you start tracking, and then the fog reveals, following your routes. Eventually, it builds your personalised map, documenting every travel and journey.\n\n# Problem\n\nI moved to London last year and I wanted to track where I've been, what parts of city I've seen and where I haven't been yet. I usually walk, drive, and cycle, and I thought it would be nice to have this kind of map that tracks all type of movements and expands with time. I was looking for app that would show all my travels, with statistics and territory breakdowns, and some gamification elements to make tracking more fun.\n\n# Comparison\n\nThere's plenty of similar apps, but none of them checks all the boxes:\n\n[…]\n\nSo I decided to build my own.\n\n# Pricing\n\nFirst **two weeks are free**, so you can try it without any commitment. After that, there is a subscription model:\n\n[…]\n\n# App Store Link\n\n[https://apps.apple.com/us/app/unmapped-walk-city-tracker/id6797821976](https://apps.apple.com/us/app/unmapped-walk-city-tracker/id6797821976)\n\nSo let me know what you think, I really appreciate your feedback!", IOSAPPS],
        ["1xguaya", "Weather app that shows which forecast is actually right where you live. Now checked against real weather stations, plus a free Apple Watch app", "Hi! I'm Nick, the solo developer of VeriSky. I built it because I kept checking several weather apps before going sailing or planning something outside, and I could never remember which one had actually been right last time. So VeriSky keep track of that: it saves what every forecast predicted, compares it with what really happened, and scores them for your location.\n\n[…]\n\nTen different forecasts came out on top for temperature somewhere. A model that's great in New York can be mediocre in Amsterdam. Picking the right one for your spot matters more than which app is the biggest.\n\n[…]\n\n[https://apps.apple.com/app/id6759251875](https://apps.apple.com/app/id6759251875)", IOSAPPS],
        ["1y7asy8", "Black Friday Sale! Learn a language by reading with Lenglio!", "App link:\n\nhttps://apps.apple.com/us/app/lenglio-language-reader/id6743641830\n\n[…]\n\nLenglio is a language learning app that helps you learn a language by reading.\n\n[…]\n\n\\-I’m a daily user of my app and am constantly working on improvements. Updates are generally monthly or more frequently. Updates include new features as well as speed improvements and bug fixes. I’m always open to suggestions and hope to make this the best language reading app. I already believe it is the best local first language reading app.\n\nPricing:\n\n[…]\n\nOne-Time Full Purchase: $4.99 (>80% off)", IOSAPPS],
        ["1xx39m1", "Storeflight: catch what App Review rejects (and what it misses) before you submit, in every app, locale and in-app purchase", "I'm the solo dev. Storeflight is a Mac app for anyone shipping iOS, Mac, tvOS or visionOS apps. 1.0 came out on Nov 6, and 1.2 just went live with a check for your notes to App Review.\n\n**Problem:**\n\nSome problems in App Store Connect get your release rejected: a missing screenshot, a subscription that isn't ready, review notes that don't explain how to get past your login. Others App Review lets through, and your buyers find them instead: a German description that's still in English, an in-app purchase with no name in 8 of 13 locales (that one was my others), or age rating questions you never answered. Checking every field in every locale by hand before each release is slow and I kept missing things.\n\n[…]\n\n**Comparison:**\n\n[…]\n\n**Pricing:**\n\nFree to download. The free plan gives the full report for one app, and you can explore three sample apps without an API key. Pro is $24.99/year or $59.99 once for Lifetime. It adds every app in your account, Check All, Copy Fix Prompt, exports, Keep in Git Repo, and the command-line tool, MCP server and CI gate.\n\nMac App Store: [https://apps.apple.com/app/id6826093172](https://apps.apple.com/app/id6826093172)", IOSAPPS],
        ["1y1jqd3", "Made a free Yomitan-style popup that works everywhere on Windows, even in games and manga", "So I use Yomitan every day, and the one thing that always bugged me is that it only lives in the browser. The moment I’m playing a game, reading a manga scan or watching something in VLC, I’m back to copy-pasting.\n\nSo I made YomiDesktop. You hover a word anywhere on screen, hold Shift (or whatever key you set, even a mouse side button) and you get the actual Yomitan popup, with your dictionaries, audio, pitch accent and the Anki button. It’s the real Yomitan engine running underneath, not a lookalike.\n\n[…]\n\nAnd it’s completely free. No account, no subscription, no “pro version”, nothing locked. It’s open source, so it stays that way.\n\nHonestly I built this with a lot of help from AI. I’m not hiding that. If that’s a dealbreaker for you, that’s fine, but then just skip the post. No need to download it or comment, I’m not going to argue about it.\n\nWhat I’d really appreciate is people trying it on stuff I don’t have:\n\n* games (this is the one I care about most)\n* manga readers / raw scans\n* different VN engines\n* other video players besides VLC\n* whatever else you read Japanese in\n\nand telling me what breaks. Which program, and what happened. A screenshot helps a ton.\n\n[…]\n\n[https://github.com/grcjariten/yomidesktop](https://github.com/grcjariten/yomidesktop)", JAPANESE],
        ["1xrpn1h", "Which Japanese translator apps actually work with no internet? My first app went live recently 😬", "", JAPANESE],
        // games are things people ask for now, so these must not count
        ["1ycc6ca", "Why are there so many dice games?", "Just a general question I suppose. It seems like 1 or 2 games involving dice seem to come out every other week or something.", GAMES],
        ["1y6dt2e", "PSA: Shattered Pixel Dungeon is the best game on IOS IMO", "It gets a lot of love from those that know, but I just wanted to support the Dev: this game has charm, incredible replayability and a lot of depth that is not immediately apparent. \n\nOn a macro level it is a dungeon story generator: by combining loot in interesting ways the story changes each time you play. It can be brutal at the start but I don’t mind the deaths that occur because they are often hilarious. \n\nTurn based, easy to play for long or short times, interesting challenges and content u …", GAMES],
        ["1y8nrkk", "9Kings is amazing but", "the newest update change the font size to be completely unreadable. \n\nThe game is fun, easy to learn but hard to master with a surprising amount of depth and challenge. The combos you can come up with make me come back for more. I really enjoyed playing this game until the latest update. Until this is fixed, I cannot recommend this game. 2/5", GAMES],
        ["1y67qg9", "Title: Looking for iOS Game Testers! 🎮", "[removed]", GAMES],
        ["1yb4hle", "Unpopular opinion: I'm really tired of pixelated games", "Most ipads and iphones have unbelievable chipset, literally can handle any game at some level, yet vast majority of the games are 8bit pixelated games, like billions of them. \n\nI think there should be more PC port games and AAA games for iOS", GAMES],
        // shopping and a product question: "where do I find" and "does anyone use them" need an app or a place in the post
        ["1y6jaey", "Where do I find those low calorie meringue cookies in Ontario ?", "Yes I like meringues , I wanna make cereal with them.", FOOD],
        ["1xqqsk8", "Where do I find those low calorie bread/buns ?", "I live in Ontario Canada but I can’t seem to find only low calorie alternatives like in the states for either cheap or even existing. same with those sugar free jolly ranchers and stuff. Any help?", FOOD],
        ["1xx22zu", "Are zero calorie water flavorings with aspartame okay? Does anyone use them?", "", FOOD],
        // "I don't think I need any other tool"
        ["1xla1j7", "TIL Google Translate website also has image translation feature.", "Even though the feature was in plain sight, I thought image translation was limited to their mobile apps. I hope I am the only one who didn't notice. \n\nHonestly combined with their superb handwriting input, I don't think I need any other tool as far as extracting text is concerned.", JAPANESE],
    ]

    // three real asks from r/Semaglutide and r/WegovyWeightLoss: what a GLP-1 tracker would want to find
    const glp1: [string, string, string][] = [
        ["1x01uyq", "Shot and weight tracking APPs.", "Hi all! I'm relatively new to this. From reading through the posts, I have noted many people using tracking apps. I downloaded MeAgain. However, I am not in love with it. Are there any good free or minimally priced apps you recommend? I'm not looking at paying a subscription for a tracking app. Thank you."],
        ["1x4htm5", "Best free/cheap apps for med and food logging?", "Hi all. I finally quit Noom med and am getting my Rx elsewhere . It was $$, but I did appreciate the logging and the accountability it inspired. I’m looking got a free or cheap app for logging meals (protein & fiber counts helpful) as well as meds. Thanks!"],
        ["1xnpayd", "Apps and tips for a newbie", "I just started the Wegovy shot yesterday and I want to be really successful at it, and I'm just wondering if anyone can suggest apps (preferably free ones) that will help me with the journey, and any tips and tricks anyone can suggest. TIA!"],
    ]

    for (const [id, title, text, terms] of realAsks) {
        it(`counts ${id} "${title.slice(0, 60)}"`, () => {
            const match = requestIntent(title, text, terms)
            assert.ok(match.score >= 4, `scored ${match.score}: ${JSON.stringify(match)}`)
        })
    }

    for (const [id, title, text, terms] of realNotAsks) {
        it(`doesn't count ${id} "${title.slice(0, 60)}"`, () => {
            const match = requestIntent(title, text, terms)
            assert.ok(match.score < 4, `scored ${match.score}: ${JSON.stringify(match)}`)
        })
    }

    it("says a launch post is the maker's, even with ask-like lines in it", () => {
        for (const id of ["1y8hp3n", "1xguaya", "1y7asy8", "1xx39m1", "1y1jqd3"]) {
            const [, title, text, terms] = realNotAsks.find(([other]) => other === id)!
            const match = requestIntent(title, text, terms)
            assert.ok(match.phrases.length > 0, id)
            assert.equal(match.maker, true, id)
            assert.equal(match.score, 0, id)
        }
    })

    it("still scores the three GLP-1 asks 9 to 13", () => {
        for (const [id, title, text] of glp1) {
            const {score} = requestIntent(title, text, ["app", "apps"])
            assert.ok(score >= 9 && score <= 13, `${id} scored ${score}`)
        }
    })

    it("counts a word once when the terms have it singular and plural", () => {
        for (const [id, title, text] of glp1) {
            const both = requestIntent(title, text, ["app", "apps"])
            const one = requestIntent(title, text, ["app"])
            assert.equal(both.score, one.score, id)
            assert.deepEqual(both.terms, ["app"], id)
        }
    })

    it("lets a clear ask through without any of the terms when they're optional", () => {
        // note 21: the first r/CICO run's narrower terms
        const narrow = ["calorie app", "macro app", "food tracker", "tracking app", "photo", "cal ai", "myfitnesspal"]
        const [, title, text] = realAsks.find(([id]) => id === "1y1cry5")!
        assert.equal(requestIntent(title, text, narrow).score, 0)
        const optional = requestIntent(title, text, narrow, {termsOptional: true})
        assert.ok(optional.score >= 4, JSON.stringify(optional))
        assert.deepEqual(optional.terms, [])
        // a food question doesn't get in on its own
        for (const id of ["1xrhyhf", "1xqxdw2", "1x10mn1", "1wl2zx6", "1y3appq"]) {
            const [, foodTitle, foodText] = realNotAsks.find(([other]) => other === id)!
            assert.ok(requestIntent(foodTitle, foodText, narrow, {termsOptional: true}).score < 4, id)
        }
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
        assert.deepEqual(found.searched.filter((s) => s.failed), [{subreddit: "broken", term: "turbulence", found: 0, failed: true}, {subreddit: "broken", term: "bumpy", found: 0, failed: true}])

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

    it("keeps the upvotes in score and puts its own in requestScore", async () => {
        const source: PostSource = {name: "archive", searchPosts: async () => [post("a", "Is there an app that predicts turbulence?", 2, {score: 37})]}
        const [candidate] = (await findRequests(source, {subreddits: ["fearofflying"], terms: ["turbulence"]})).candidates
        assert.equal(candidate!.score, 37)
        assert.equal(candidate!.requestScore, requestIntent("Is there an app that predicts turbulence?", "", ["turbulence"]).score)
    })

    it("keeps what a scan read before it failed, says how far back it got, and reports each page", async () => {
        const progress: FindProgress[] = []
        const source: PostSource = {
            name:        "archive",
            searchPosts: async () => assert.fail("shouldn't search per term"),
            async scan(subreddit, _since, _max, _signal, onPage) {
                if (subreddit === "flying") return [post("c", "Is there an app for turbulence?", 1)]
                onPage?.([post("a", "Is there an app that predicts turbulence?", 2)])
                onPage?.([post("b", "Turbulence today", 5)])
                throw new Error("the archive said no to /api/posts/search (422): Timeout. Maybe slow down a bit.")
            }
        }
        const found = await findRequests(source, {subreddits: ["fearofflying", "flying"], terms: ["turbulence"], onProgress: (p) => progress.push(p)})

        assert.deepEqual(found.candidates.map((c) => c.id), ["a", "c"])
        assert.equal(found.searched[0]!.failed, true)
        assert.equal(found.searched[0]!.found, 2)
        assert.equal(found.searched[0]!.oldest!.slice(0, 10), new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10))
        assert.deepEqual(found.searched[1], {subreddit: "flying", term: "*", found: 1})
        assert.deepEqual(found.errors, [{subreddit: "fearofflying", term: "*", error: "the archive said no to /api/posts/search (422): Timeout. Maybe slow down a bit."}])
        assert.deepEqual(progress.map((p) => [p.subreddit, p.read, Boolean(p.error)]), [["fearofflying", 1, false], ["fearofflying", 2, false], ["fearofflying", 2, true]])
    })

    it("stops when it's told to, without keeping anything", async () => {
        const controller = new AbortController()
        const source: PostSource = {
            name:        "archive",
            searchPosts: async () => [],
            async scan(_subreddit, _since, _max, _signal, onPage) {
                onPage?.([post("a", "Is there an app that predicts turbulence?", 2)])
                controller.abort()
                throw new Error("aborted")
            }
        }
        await assert.rejects(findRequests(source, {subreddits: ["fearofflying"], terms: ["turbulence"], signal: controller.signal}), /aborted/)
    })

    it("counts a clear ask that mentions none of the terms when they're optional", async () => {
        const source: PostSource = {name: "archive", searchPosts: async () => [], scan: async () => [post("a", "Is there an app that tracks this?", 2), post("b", "Any turbulence apps?", 2)]}
        const strict = await findRequests(source, {subreddits: ["fearofflying"], terms: ["turbulence"]})
        assert.deepEqual(strict.candidates.map((c) => c.id), ["b"])
        const loose = await findRequests(source, {subreddits: ["fearofflying"], terms: ["turbulence"], termsOptional: true})
        assert.deepEqual(loose.candidates.map((c) => c.id).sort(), ["a", "b"])
    })
})
