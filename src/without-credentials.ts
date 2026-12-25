/**
 * `text` with any credential in it replaced, found by the form it is written
 * in, percent-encoded or not: the password of an address (`user:…@host`), a
 * named one (`token=…`, `"password":"…"`), and a bare bearer or basic value.
 *
 * 🔴 **For every word of an error that leaves this container.** A message is
 * whatever the thrower quoted; Node quotes a whole `Authorization` header it
 * refuses to send.
 */
export function withoutCredentials(text: string): string {
  return replaced(
    text.length <= MOST_READ
      ? text
      : // The `@` is for a password cut before its own.
        `${text.slice(0, MOST_READ)}…@`,
  );
}

/**
 * The most of a text that is read, in characters: twice the longest anything
 * files (`message`, 2,000). A refused account's answer may be 12 MB.
 */
const MOST_READ = 4_000;

/**
 * 🔴 **Reads a text once, however it is made**: a page has a say in these words
 * too. A rule that looks ahead of a name must stop within a few characters,
 * or it does so again from every name. Exported for its check only.
 */
export function replaced(text: string): string {
  // The address first: a password holding "token:" is no longer one after it.
  return text
    .replace(/\S+/g, (word) => withoutLogin(word, AFTER_A_SCHEME))
    .replace(/[^\s"'<>]+/g, (word) => withoutLogin(word, AFTER_A_COLON))
    .replace(PHRASE, "$1$2$<quote>[redacted]")
    .replace(
      WORD,
      (whole: string, name?: string, is?: string, quote?: string) =>
        name === undefined ? whole : `${name}${is}${quote ?? ""}[redacted]`,
    )
    .replace(BEARER, "$1[redacted]")
    .replace(BASIC, "$1[redacted]");
}

/** Where a password begins: whatever it holds, quotes included, up to the `@`. */
const AFTER_A_SCHEME = /(?:\/\/|%2F%2F)[^\s/:@]{0,100}?(?::|%3A)/i;
const AFTER_A_COLON = /:(?!\/\/)|%3A(?!%2F%2F)/i;

function withoutLogin(word: string, begins: RegExp): string {
  const at = Math.max(word.lastIndexOf("@"), word.lastIndexOf("%40"));
  const found = at === -1 ? null : begins.exec(word.slice(0, at));
  return found === null
    ? word
    : `${word.slice(0, found.index)}${found[0]}[redacted]${word.slice(at)}`;
}

/** Between a name and its value. */
const IS = String.raw`((?:\\*["']|%22)?\s*(?:[:=]|%3[AD])\s*(?:%22)?)`;
/** To the quote that closes it: an escaped one, or one inside a word, does not. */
const QUOTED = String.raw`(?<quote>\\*["'])[\s\S]*?(?=(?<!\\)\k<quote>(?!\w)|$)`;
/** An object or a list, whose strings may hold a bracket. */
const NESTED = String.raw`[{[](?:"(?:\\.|[^"\\])*"?|[^{}[\]"])*[}\]]?`;
const GAP = String.raw`(?:\s|%20|\+)+`;
/** Not the end of a word: a credential may begin with one. */
const GOES_ON = String.raw`[\w+/=~%-]|\.\w`;

/** Names whose value may hold spaces and commas: unquoted, the line goes. */
const PHRASE = new RegExp(
  String.raw`(authorization|passw(?:or)?d|passphrase|pwd|(?<![a-z])p(?:ass|w)|secret)${IS}(?:${QUOTED}|${NESTED}|[^;&\r\n]+)`,
  "gi",
);

/**
 * 🔴 A name of any kind between the one we know and the value, which is not
 * it: "missing key: x-api-key: …". Bounded: see `replaced`.
 */
const ANOTHER_NAME = String.raw`(?:["']?[\w.$-]{0,40}["']?\s{0,9}[:=]\s+)?`;
/**
 * Names whose value is one word. A bare `key` only as a word: not "monkey".
 * What a parser says of a page is kept: "missing key: productPrice",
 * "Unexpected token : in JSON".
 */
const WORD = new RegExp(
  String.raw`\b(?:missing|unexpected)\s+(?:key|token)\s*[:=]\s*["']?[a-z_$][a-z_$.]{0,40}(?!["']?\s*[:=]|${GOES_ON})` +
    String.raw`|(signature|token|credentials?|(?:api|access|secret|private|auth)[-_ ]?key|(?<![a-z])key)${IS}` +
    String.raw`${ANOTHER_NAME}(?:${QUOTED}|${NESTED}|(?:(?:bearer|basic)${GAP})?(?:(?!%2[26])[^\s"',;&<>])+)`,
  "gi",
);

/** After a bare scheme, unless it is a word written about one. */
const BEARER = new RegExp(
  String.raw`\b(bearer${GAP})(?!(?:realm|scope|error)=|(?:auth(?:entication|orization)?|tokens?|keys?|credentials?|scheme|header|is|was|and|or|not)(?!${GOES_ON}))[\w+/=.~%-]+`,
  "gi",
);
/** "Basic" is an ordinary word: what follows it is one too if letters alone. */
const BASIC = new RegExp(
  String.raw`\b((?:[Bb]asic|BASIC)${GAP})(?![A-Za-z][a-z]{0,14}(?!${GOES_ON}))[\w+/=.~%-]+`,
  "g",
);
