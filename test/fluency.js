// The speaking signals read from a transcript ("Your speaking", workers/lib/fluency.js): pure,
// Node and Bare alike
const test = require('brittle')
const { analyze, listsOf } = require('../workers/lib/fluency')

const say = (text, start = 0, end = start + 2000) => ({ text, start, end })
const en = (...segments) => analyze({ lang: 'en', segments })
const pt = (...segments) => analyze({ lang: 'pt', segments })

test('should count words said again right away, and phrases', (t) => {
  const result = en(say('I I think I think the the the plan is fine.'))
  t.alike(result.repetitions, [
    { text: 'the', count: 2 },
    { text: 'i', count: 1 }
  ])
  t.alike(result.phrases, [{ text: 'i think', count: 1 }])
  t.is(result.counts.repetitions, 3)
  t.is(result.counts.phrases, 1)
  t.is(result.words, 11)

  t.alike(en(say('I think I think I think so')).phrases, [{ text: 'i think', count: 2 }])
  t.alike(
    en(say('we can do we can do it')).phrases,
    [{ text: 'we can do', count: 1 }],
    'three words before two'
  )
  t.alike(en(say('I, I, I was going')).repetitions, [{ text: 'i', count: 2 }], 'commas too')
})

test('should not count grammar, emphasis, numbers or sentences as repetitions', (t) => {
  const none = (result, why) => {
    t.alike(result.repetitions, [], why)
    t.alike(result.phrases, [], why)
  }
  none(en(say('No no, I said that that one was really really good.')), 'doubles that are words')
  none(en(say('Call 5 5 5 now.')), 'numbers')
  none(en(say('Go. Go now.')), 'a sentence ended between them')
  none(en(say('the plan'), say('plan', 5000, 6000)), 'said again much later')
  none(en(say('I think', 0, 1000), say('I think', 5000, 6000)), 'a phrase again much later')
  none(en(say('um um um')), 'fillers count as fillers')
  none(pt(say('Não não, é é isso.')), 'Portuguese doubles')
  t.alike(en(say('the the the the')).phrases, [], 'one word four times is no phrase')
  t.alike(en(say('the the the the')).repetitions, [{ text: 'the', count: 3 }])
})

test('should count a word said again across two utterances close together', (t) => {
  const result = en(say('so I went to the', 0, 1000), say('the shop', 1800, 2500))
  t.alike(result.repetitions, [{ text: 'the', count: 1 }])
})

test('should not count the words of a repeated phrase again, but count a word before it', (t) => {
  const inside = en(say('a b a a b a'))
  t.alike(inside.phrases, [{ text: 'a b a', count: 1 }])
  t.alike(inside.repetitions, [], 'the "a a" in the middle is the phrase')
  const before = en(say('x x y x y'))
  t.alike(before.phrases, [{ text: 'x y', count: 1 }])
  t.alike(before.repetitions, [{ text: 'x', count: 1 }], 'the first "x x" is a word said again')
})

test('should list the six most repeated, the most said first', (t) => {
  const words = ['g', 'f', 'e', 'd', 'c', 'b', 'a']
  const text = words.map((w) => w + ' ' + w).join(' ') + ' a a'
  const result = en(say(text))
  t.is(result.repetitions.length, 6)
  t.alike(result.repetitions[0], { text: 'a', count: 3 })
  t.alike(
    result.repetitions.slice(1).map((r) => r.text),
    ['b', 'c', 'd', 'e', 'f'],
    'ties in order'
  )
  t.is(result.counts.repetitions, 9, 'the counts are of all of them')
})

test('should find words that started over', (t) => {
  const result = en(say('b-b-but th- then w-w-what I-I said, and pro- problems'))
  t.alike(
    result.partWords.map((part) => part.text),
    ['b-b-but', 'th-', 'w-w-what', 'i-i', 'pro-']
  )
  t.is(result.partWords[0].at, 0, 'when the utterance began')
  t.alike(
    en(say('bye-bye, so-so, ha-ha, co-op, well-known')).partWords,
    [],
    'whole words doubled or joined'
  )
  t.alike(en(say('th--')).partWords, [{ text: 'th-', at: 0 }], 'dashes at the end, one')
  t.is(en(say('th-th-that')).counts.partWords, 1)
})

test('should find a few letters that begin the next word, when they are not a word', (t) => {
  t.alike(
    pt(say('eu fui na fa faculdade')).partWords.map((p) => p.text),
    ['fa'],
    '"fa faculdade"'
  )
  t.alike(pt(say('pro professor')).partWords, [], '"pro" is a word in Portuguese')
  t.alike(en(say('interested in information')).partWords, [], '"in" is a word')
  t.alike(en(say('a apple')).partWords, [], 'one letter is too little to tell')
  t.alike(en(say('abcd abcde')).partWords, [], 'four letters is a word')
  t.alike(en(say('pr, problem')).partWords, [], 'a comma between')
  t.alike(en(say('pr. Problem')).partWords, [], 'a sentence between')
  t.alike(en(say('pr pr')).partWords, [], 'not a longer word')
  t.alike(en(say('pr'), say('problem', 3000, 4000)).partWords, [], 'too long after')
  t.alike(en(say('pr2 pr2a')).partWords, [], 'letters only')
  t.alike(en(say('pr')).partWords, [], 'nothing after')
})

test('should count filled pauses, however Whisper spells them', (t) => {
  const result = en(say('Um, umm, uh, uhh, uhm, er, erm, ah, hmm, hm, mm, mmm, okay.'))
  t.alike(result.fillers, { um: 2, uh: 2, uhm: 1, er: 2, ah: 1, hm: 2, mm: 2 })
  t.is(result.counts.fillers, 12)
  const portuguese = pt(say('Éé, ééé, eh, ã, hã, ahn, hum, humm, hm, uhm, mm.'))
  t.alike(portuguese.fillers, { éé: 2, eh: 1, ã: 1, hã: 1, ahn: 1, hum: 2, hm: 1, uhm: 1, mm: 1 })
  const spanish = analyze({ lang: 'es', segments: [say('Eh, em, emm, mm, hm.')] })
  t.alike(spanish.fillers, { eh: 1, em: 2, mm: 1, hm: 1 })
  t.alike(en(say('m, a e.')).fillers, {}, 'a single m is not a hum')
})

test('should count a plain "é" only where it is a hesitation', (t) => {
  t.alike(pt(say('Isso é bom. É verdade.')).fillers, {}, 'the verb')
  t.alike(pt(say('a gente vai, é, fazer isso')).fillers, { é: 1 }, 'between commas')
  t.alike(pt(say('é... eu acho')).fillers, { é: 1 }, 'drawn out')
  t.alike(pt(say('é… eu acho')).fillers, { é: 1 })
  t.alike(pt(say('é é isso')).fillers, { é: 1 }, 'said twice is one hesitation')
  t.alike(pt(say('Foi o que é. É isso')).fillers, {}, 'a sentence between')
  t.alike(pt(say('isso é'), say('é bom', 5000, 6000)).fillers, {}, 'far apart')
  t.alike(pt(say('isso, é'), say(', bom', 3000, 4000)).fillers, {}, 'commas in two utterances')
  t.alike(en(say('é é')).fillers, {}, 'not in English')
})

test('should count discourse markers only where they work as fillers', (t) => {
  t.alike(
    en(say('So, it was, like, huge, you know.')).fillers,
    { so: 1, like: 1, 'you know': 1 },
    'opening with a comma, between commas, a tag at the end'
  )
  t.alike(en(say('So I went home. Well I think so.')).fillers, { so: 1, well: 1 }, 'openers')
  t.alike(en(say('it was like...')).fillers, { like: 1 }, 'trailing off')
  t.alike(
    en(say('I like it. Right now I would like the one you like. That was right.')).fillers,
    {},
    'the words as words'
  )
  t.alike(en(say('Right, I see.')).fillers, { right: 1 }, 'an opener with a comma')
  t.alike(en(say('Right.')).fillers, {}, 'a word alone')
  t.alike(en(say('So.')).fillers, {}, 'an opener that says nothing after')
  t.alike(en(say('So')).fillers, {}, 'or that ends the utterance')
  t.alike(en(say('It works, right?')).fillers, { right: 1 }, 'a tag')
  t.alike(en(say('It works, right')).fillers, { right: 1 }, 'a tag that ends the utterance')
  t.alike(en(say('It works, right there')).fillers, {}, 'not a tag: it goes on')
  t.alike(en(say('Do you know what I mean, I mean, now')).fillers, { 'i mean': 1 })
  t.alike(en(say('do you'), say('know', 500, 900)).fillers, {}, 'a phrase across utterances')
  t.alike(en(say('you. Know it')).fillers, {}, 'a phrase across sentences')
})

test('should read Portuguese markers, "né" anywhere', (t) => {
  t.alike(
    pt(say('Éé... então, tipo, eu acho que foi legal, né? Aí ele disse que, tipo assim, não.'))
      .fillers,
    { éé: 1, então: 1, tipo: 1, né: 1, aí: 1, 'tipo assim': 1 }
  )
  t.alike(pt(say('foi bom né')).fillers, { né: 1 })
  t.alike(pt(say('Bom dia, pessoal. Tá bom. Assim que puder, olha o tipo de coisa.')).fillers, {})
  t.alike(pt(say('Foi legal, sabe?')).fillers, { sabe: 1 })
  t.alike(pt(say('Você sabe.')).fillers, {}, 'a tag needs its comma')
  t.alike(pt(say('Bom, vamos lá')).fillers, { bom: 1 })
})

test('should read Spanish markers', (t) => {
  const spanish = analyze({ lang: 'es', segments: [say('Pues, o sea, este libro, vale?')] })
  t.alike(spanish.fillers, { pues: 1, 'o sea': 1, vale: 1 }, '"este" is "this" here; "vale?" a tag')
  t.alike(spanish.langs, ['es'])
  t.is(spanish.counted, 6)
  const bueno = analyze({ lang: 'es', segments: [say('Bueno, pues, el proyecto va bien, ¿no?')] })
  t.alike(bueno.fillers, { bueno: 1, pues: 1 })
})

test('should count fillers only in a language it has lists for, never with another', (t) => {
  // German: "er" is "he" and "um" is "at", no English fillers
  const german = analyze({
    lang: 'de',
    segments: [say('Ich glaube, er hat um drei Uhr angerufen. Er er kommt.')]
  })
  t.alike(german.fillers, {})
  t.alike(german.repetitions, [], 'not even a word said twice: "er er" may be grammar there')
  t.is(german.words, 11, 'the words are still counted')
  t.is(german.counted, 0, 'none of them read for fillers')
  t.alike(german.langs, [])
  t.alike(german.others, ['de'])
  t.is(german.fillersPerMinute, null, 'not available, which is not 0')
  // Portuguese: "um" is "one" and "em" "in"
  const portuguese = pt(say('Tem um projeto em São Paulo e um em Lisboa.'))
  t.alike(portuguese.fillers, {}, 'no English or Spanish list for Portuguese words')
  t.alike(portuguese.langs, ['pt'])
  t.alike(portuguese.others, [])
  // Arabic: "لا لا" is "no no", and a short word that begins the next one is a word
  const arabic = analyze({
    lang: 'ar',
    segments: [say('لا لا، ما في مشكلة. من منزله يعني، طيب')]
  })
  t.alike(arabic.repetitions, [])
  t.alike(arabic.partWords, [])
  t.alike(arabic.fillers, {})
  t.is(arabic.counted, 0)
  t.alike(arabic.others, ['ar'])
  // Nobody could tell the language, and nothing else said tells it: nothing is counted
  const unknown = analyze({ lang: '', segments: [say('Um, tipo, pues, the plan.')] })
  t.alike(unknown.fillers, {})
  t.alike(unknown.others, [''])
  t.alike(analyze({ lang: 'fr', segments: [say('Euh, uh.')] }).fillers, {})
})

test('should read each segment in its own language', (t) => {
  const mixed = analyze({
    segments: [
      { ...say('Um, I think so.', 0, 2000), lang: 'en' },
      { ...say('Um projeto em casa, né?', 3000, 5000), lang: 'pt-BR' },
      { ...say('Er hat um drei angerufen.', 6000, 8000), lang: 'de' }
    ]
  })
  t.alike(mixed.fillers, { um: 1, né: 1 }, 'the English "um", the Portuguese "né", no German')
  t.alike(mixed.langs, ['en', 'pt'])
  t.alike(mixed.others, ['de'])
  t.is(mixed.words, 14)
  t.is(mixed.counted, 9)
  // A segment too short to tell the language of is in the one everything else was said in
  const short = analyze({
    segments: [
      { ...say('Eu acho que sim', 0, 2000), lang: 'pt' },
      { ...say('Éé, né', 3000, 4000), lang: '' }
    ]
  })
  t.alike(short.fillers, { éé: 1, né: 1 })
  t.alike(short.others, [])
  // …but not when two languages were heard
  const two = analyze({
    segments: [
      { ...say('I think so', 0, 2000), lang: 'en' },
      { ...say('Eu acho que sim', 3000, 5000), lang: 'pt' },
      { ...say('Um, ok', 6000, 7000), lang: '' }
    ]
  })
  t.alike(two.fillers, {})
  t.alike(two.others, [''])
})

test('should count words by what the script writes them with', (t) => {
  const japanese = analyze({ lang: 'ja', segments: [say('今日は会議を始めましょう。')] })
  t.is(japanese.words, 7, 'Unicode word breaks, not one "word" between spaces')
  const chinese = analyze({ lang: 'zh', segments: [say('我们明天开会。Hello world')] })
  t.is(chinese.words, 5)
  t.is(en(say('so-so b-b-but')).words, 2, 'spaced scripts: what is between spaces')
})

test('should judge the pace by English bands only for English', (t) => {
  const words = (count) => Array.from({ length: count }, (_, i) => 'w' + i).join(' ')
  t.alike(en(say(words(28), 0, 12000)).pace, { wpm: 140, level: 'steady' })
  t.alike(pt(say(words(28), 0, 12000)).pace, { wpm: 140, level: null }, 'a rate, no verdict')
  const japanese = analyze({ lang: 'ja', segments: [say('今日は会議を始めましょう。', 0, 12000)] })
  t.alike(japanese.pace, { wpm: 35, level: null })
  const both = analyze({
    segments: [
      { ...say(words(14), 0, 6000), lang: 'en' },
      { ...say(words(14), 6000, 12000), lang: 'es' }
    ]
  })
  t.alike(both.pace, { wpm: 140, level: null }, 'not all English: no English verdict')
  // the fillers a minute are over the time spoken in a language they are counted in
  const half = analyze({
    segments: [
      { ...say('um ' + words(9), 0, 12000), lang: 'en' },
      { ...say(words(10), 12000, 24000), lang: 'de' }
    ]
  })
  t.is(half.fillersPerMinute, 5)
})

test('should take a language as Whisper or the computer names it', (t) => {
  t.ok(listsOf('pt-BR').pt)
  t.ok(listsOf('PT').pt)
  t.absent(listsOf('en').pt)
  t.ok(listsOf('en_US').doubles.has('very'))
  t.is(listsOf(undefined), null, 'no lists for no language')
  t.is(listsOf('de'), null, 'nor for a language Capy has none for')
  t.alike(
    listsOf('pt').markers[0],
    ['tipo', 'assim'],
    'the longest markers first, so they win over their first word'
  )
})

test('should find long pauses inside a sentence, between utterances', (t) => {
  const result = en(
    say('and then I', 0, 1000),
    say('went home.', 2500, 3500), // s after "I": inside a sentence
    say('Later', 4000, 4500), // after a full stop: a sentence ended
    say('we', 10000, 10500), // s: they stopped talking
    say('talked,', 11000, 11500), // s: no long pause
    say('about it', 13000, 14000) // s after a comma: inside the sentence
  )
  t.alike(result.pauses, [
    { at: 1000, ms: 1500 },
    { at: 11500, ms: 1500 }
  ])
  t.is(result.counts.pauses, 2)
  t.alike(en(say('“Is it?”', 0, 1000), say('yes', 2500, 3000)).pauses, [], 'a question in quotes')
  t.alike(en(say('', 0, 1000), say('', 2500, 3000)).pauses, [], 'times only, no words')
  t.alike(en(say('ok', 0, 1000), say('...', 2500, 3000)).pauses, [], 'no word after')
  // a sentence ends in any script: after an Arabic or a Chinese question the gap is no pause
  const arabic = analyze({
    lang: 'ar',
    segments: [say('هل هو جاهز؟', 0, 1000), say('نعم', 2500, 3000)]
  })
  t.alike(arabic.pauses, [])
  const chinese = analyze({
    lang: 'zh',
    segments: [say('准备好了吗？', 0, 1000), say('好的', 2500, 3000)]
  })
  t.alike(chinese.pauses, [])
  const open = analyze({
    lang: 'ar',
    segments: [say('ثم ذهبنا', 0, 1000), say('إلى البيت', 2500, 3000)]
  })
  t.alike(open.pauses, [{ at: 1000, ms: 1500 }], 'pauses are read in every language')
})

test('should take segments in any order, and anything it gets', (t) => {
  const result = en(say('the', 3000, 3500), say('and the', 0, 2500))
  t.alike(result.repetitions, [{ text: 'the', count: 1 }], 'by when they began')
  const odd = analyze({
    lang: 'en',
    segments: [null, { text: 5 }, { text: 'um', start: 'x', end: NaN }, say('hello')]
  })
  t.is(odd.words, 2)
  t.alike(odd.fillers, { um: 1 })
  t.alike(analyze(), {
    words: 0,
    counted: 0,
    langs: [],
    others: [],
    repetitions: [],
    phrases: [],
    partWords: [],
    fillers: {},
    fillerHits: [],
    pauses: [],
    counts: { repetitions: 0, phrases: 0, partWords: 0, fillers: 0, pauses: 0 },
    pace: { wpm: 0, level: null }, // nothing said is not a slow pace
    fillersPerMinute: null
  })
  t.is(en(say('(Laughs) — “Hello!” 100%')).words, 3, 'punctuation is not a word')
})

test('should give the same answer for the same segments', (t) => {
  const segments = [say('Um, I I think, like, the the b-b-but', 0, 3000), say('ok', 4500, 5000)]
  t.alike(en(...segments), en(...segments))
  t.alike(JSON.parse(JSON.stringify(en(...segments))), en(...segments), 'plain data')
})
