import {
  toCamelCase as oagenToCamelCase,
  toPascalCase as oagenToPascalCase,
  toSnakeCase as oagenToSnakeCase,
} from '@workos/oagen';

// ---------------------------------------------------------------------------
// Acronym casing
// ---------------------------------------------------------------------------

const ACRONYMS = new Set(['CORS', 'MFA', 'OIDC', 'PKCE', 'RBAC']);

/**
 * The acronyms of the WorkOS API, in addition to `ACRONYM_SET` of
 * `@workos/oagen` (SSO, FGA, SAML, SCIM, JWT, HMAC, M2M and OAuth).
 *
 * This set is the only source for these acronyms. Do not add a replacement
 * table to an emitter: a second source lets two SDKs of one style give
 * different names to one schema (oagen-emitters#207). A table for the
 * convention of one language can stay in its emitter. The initialisms of Go
 * (`API`, `URL`, `ID`) are an example.
 *
 * An entry applies to a full word only, thus `Corsair` stays `Corsair`. Each
 * new entry renames public identifiers in the SDKs that use the `capitals`
 * style. Regenerate the SDKs and examine the differences before you add one.
 */
export const SDK_ACRONYMS: ReadonlySet<string> = ACRONYMS;

/**
 * How a language writes an acronym in a PascalCase or camelCase name.
 * `capitals` gives `SSOProfile` and `usesPKCE`. `title` gives `SsoProfile`
 * and `usesPkce`.
 */
export type AcronymStyle = 'capitals' | 'title';

/**
 * The acronym style of each SDK language. The list of acronyms is the same
 * for all languages. Only the style is different, and the style guide of the
 * language decides it:
 *
 * - `capitals`: Go (initialisms), Python (PEP 8), Ruby and Elixir (community
 *   style guides), Swift (API Design Guidelines).
 * - `title`: C# (.NET capitalization conventions), Rust (API Guidelines,
 *   C-CASE), Kotlin (coding conventions). The Android SDK is Kotlin.
 * - TypeScript and PHP have no rule. They use `capitals`, as the
 *   hand-written code of those SDKs does.
 *
 * A change of style renames public identifiers in that SDK.
 */
export const ACRONYM_STYLE = {
  android: 'title',
  dotnet: 'title',
  elixir: 'capitals',
  go: 'capitals',
  ios: 'capitals',
  kotlin: 'title',
  node: 'capitals',
  php: 'capitals',
  python: 'capitals',
  ruby: 'capitals',
  rust: 'title',
} as const satisfies Record<string, AcronymStyle>;

export type SdkLanguage = keyof typeof ACRONYM_STYLE;

/** The two casing functions of one emitter. */
export interface Casing {
  toPascalCase(s: string): string;
  toCamelCase(s: string): string;
}

/**
 * `WorkOS` has capitals in the middle of the word. An acronym set can only
 * write a word fully in capitals, thus these two patterns do the conversion.
 * The first pattern makes each function idempotent: without it, a second
 * conversion splits `WorkOS` into `Work` and `OS` and gives `WorkOs`.
 */
const BRAND_INPUT = /WorkOS(?![a-z])/g;
const BRAND_WORD = /Workos(?=[A-Z0-9]|$)/g;

/**
 * The brand spelling in a name that already has its casing: `Workos` is
 * `WorkOS`. Use this function for a name that the caller gave, such as a
 * namespace. `toPascalCase` is not correct there, because it changes the
 * other capitals of the name (`AcmeAPI` becomes `AcmeApi`).
 */
export function withBrandSpelling(s: string): string {
  return s.replace(BRAND_WORD, 'WorkOS');
}

/**
 * PascalCase in the `capitals` style: `authentication_mfa_failed` is
 * `AuthenticationMFAFailed` and `workos_connect` is `WorkOSConnect`.
 *
 * This is the form of a name in the IR and in prose, and the shared modules
 * use it. An emitter must not import this function or `toPascalCase` of
 * `@workos/oagen`. It gets the casing of its language from `casingFor`
 * (test/shared/acronym-casing.test.ts enforces this rule).
 */
export function toPascalCase(s: string): string {
  return oagenToPascalCase(s.replace(BRAND_INPUT, 'Workos'), ACRONYMS).replace(BRAND_WORD, 'WorkOS');
}

/**
 * camelCase in the `capitals` style: `create_cors_origin` is
 * `createCORSOrigin`. The first word is always in lowercase, thus
 * `mfa_factor` is `mfaFactor`. The rule for `toPascalCase` applies: an
 * emitter gets this function from `casingFor`.
 */
export function toCamelCase(s: string): string {
  return oagenToCamelCase(s.replace(BRAND_INPUT, 'Workos'), ACRONYMS).replace(BRAND_WORD, 'WorkOS');
}

/**
 * Words that have one spelling in each style: a brand, or a compound that
 * `@workos/oagen` reads as one word. `M2M` stays `M2M`, because `M2m` is not
 * a word that a reader knows.
 */
const FIXED_WORDS: ReadonlyMap<string, string> = new Map([
  ['oauth', 'OAuth'],
  ['m2m', 'M2M'],
  ['workos', 'WorkOS'],
]);

/**
 * One lowercase word in the `title` style. `FIXED_WORDS` is a `Map`: an
 * object literal also answers for `constructor`, which is a valid word in a
 * schema name.
 */
function titleWord(word: string): string {
  return FIXED_WORDS.get(word) ?? word.charAt(0).toUpperCase() + word.slice(1);
}

/** The lowercase words of a name. `@workos/oagen` does the split, thus the two styles see the same words. */
function wordsOf(s: string): string[] {
  return oagenToSnakeCase(s.replace(BRAND_INPUT, 'Workos')).split('_').filter(Boolean);
}

const CAPITALS: Casing = { toPascalCase, toCamelCase };

const TITLE: Casing = {
  toPascalCase: (s) => wordsOf(s).map(titleWord).join(''),
  toCamelCase: (s) =>
    wordsOf(s)
      .map((word, i) => (i === 0 ? word : titleWord(word)))
      .join(''),
};

/**
 * The casing functions of one emitter, in the acronym style of its language.
 * Each emitter calls this function one time, in its `naming.ts`, and all
 * files of the emitter use that result.
 */
export function casingFor(language: SdkLanguage): Casing {
  return ACRONYM_STYLE[language] === 'title' ? TITLE : CAPITALS;
}

// ---------------------------------------------------------------------------
// URN stripping
// ---------------------------------------------------------------------------

/** Strip URN OAuth grant-type prefixes from discriminator-derived schema names. */
export function stripUrnPrefix(name: string): string {
  // Handles both OAuth and Oauth casing from different PascalCase implementations
  return name.replace(/^Urn(?:IetfParams|Workos)O[Aa]uthGrantType/, '');
}

// ---------------------------------------------------------------------------
// Mount-noun trimming (Stripe-style method names)
// ---------------------------------------------------------------------------

/** Split a camelCase / PascalCase identifier into words, preserving casing. */
export function splitPascalWords(name: string): string[] {
  return name.match(/[A-Z]+(?:[a-z]+|(?=[A-Z]|$))|[A-Z]?[a-z]+|[0-9]+/g) ?? [name];
}

/** Naive singularizer sufficient for matching resource nouns. */
function singularizeWord(word: string): string {
  if (word.endsWith('ies') && word.length > 3) {
    return `${word.slice(0, -3)}y`;
  }
  if (word.endsWith('s') && !word.endsWith('ss')) {
    return word.slice(0, -1);
  }
  return word;
}

function mountWordsMatch(left: string, right: string): boolean {
  return singularizeWord(left.toLowerCase()) === singularizeWord(right.toLowerCase());
}

/**
 * Strip the mount-group resource noun when it directly follows the leading
 * verb, so `listOrganizations` on the `Organizations` resource becomes `list`
 * and `getOrganizationMembership` on `OrganizationMembership` becomes `get` —
 * but `listUserAuthFactors` on `MultiFactorAuth` is left alone (the words after
 * the verb don't start with the mount noun). Matching is case-insensitive and
 * singular/plural tolerant; untrimmed words keep their original casing.
 *
 * This is the single source of truth for the family-wide convention (Go,
 * Kotlin, Swift, .NET). `mountName` must already be canonicalized to the
 * language's PascalCase class/type name so word boundaries match the method.
 */
export function trimMountedResourceFromMethod(method: string, mountName: string): string {
  const methodWords = splitPascalWords(method);
  if (methodWords.length < 2) return method;

  const mountWords = splitPascalWords(mountName);
  if (mountWords.length === 0) return method;

  let matched = 0;
  while (
    matched < mountWords.length &&
    matched + 1 < methodWords.length &&
    mountWordsMatch(methodWords[matched + 1], mountWords[matched])
  ) {
    matched++;
  }

  if (matched === 0) return method;

  return [methodWords[0], ...methodWords.slice(matched + 1)].join('');
}

/**
 * Build the GoDoc prefix for a field comment.
 * If the description already starts with a verb (e.g., "Distinguishes...", "Indicates..."),
 * returns just the lowered description. Otherwise prepends "is ".
 *
 *   fieldDocComment("ID", "the unique identifier")   → "ID is the unique identifier"
 *   fieldDocComment("Object", "Distinguishes the X")  → "Object distinguishes the X"
 */
export function fieldDocComment(fieldName: string, description: string): string {
  const lowered = lowerFirstForDoc(description);
  if (startsWithVerb(lowered)) {
    return `${fieldName} ${lowered}`;
  }
  return `${fieldName} is ${lowered}`;
}

/** Known English 3rd-person-singular verbs that appear as OpenAPI description starters. */
const VERB_STARTERS = new Set([
  'distinguishes',
  'indicates',
  'represents',
  'contains',
  'specifies',
  'determines',
  'controls',
  'defines',
  'identifies',
  'describes',
  'returns',
  'creates',
  'deletes',
  'updates',
  'lists',
  'provides',
  'enables',
  'disables',
  'allows',
  'prevents',
  'triggers',
  'marks',
  'tracks',
  'stores',
  'holds',
  'maps',
  'links',
  'connects',
  'wraps',
  'denotes',
  'shows',
  'tells',
  'gives',
  'takes',
  'sets',
  'gets',
  'configures',
  'manages',
  'validates',
  'authenticates',
  'authorizes',
  'verifies',
  'limits',
  'restricts',
  'overrides',
  'applies',
]);

function startsWithVerb(desc: string): boolean {
  const firstWord = desc
    .split(/\s/)[0]
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  return VERB_STARTERS.has(firstWord);
}

/**
 * Words beginning with a vowel letter but a consonant /j/ or /w/ sound —
 * take "a", not "an".
 */
const CONSONANT_SOUND_INITIAL_VOWEL = new Set([
  'user',
  'unit',
  'unique',
  'united',
  'universal',
  'university',
  'european',
  'one',
  'once',
  'useful',
  'used',
  'usable',
  'ubiquitous',
]);

/**
 * Words beginning with a consonant letter but a vowel sound (silent h) —
 * take "an", not "a".
 */
const VOWEL_SOUND_INITIAL_CONSONANT = new Set(['hour', 'honest', 'honor', 'honorable', 'heir']);

/**
 * Select the correct indefinite article ("a" or "an") for a word.
 *
 * Matches English phonetics, not orthography: "a user" (consonant /j/ sound
 * despite leading 'u'), "an hour" (vowel sound despite leading 'h'). Falls
 * back to a vowel-letter regex for words not in either exception set.
 */
export function articleFor(word: string): string {
  const firstWord = word
    .split(/\s+/)[0]
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (CONSONANT_SOUND_INITIAL_VOWEL.has(firstWord)) return 'a';
  if (VOWEL_SOUND_INITIAL_CONSONANT.has(firstWord)) return 'an';
  return /^[aeiou]/i.test(word) ? 'an' : 'a';
}

/**
 * Lowercase the first character of a string for doc comments/descriptions.
 * Handles acronyms: "SSO-specific" becomes "sso-specific" not "sSO-specific".
 * "JSONSchema" becomes "jsonSchema", "IP Address" becomes "ip Address".
 */
export function lowerFirstForDoc(s: string): string {
  if (!s) return s;
  const acronymMatch = s.match(/^[A-Z]{2,}/);
  if (acronymMatch) {
    const acronym = acronymMatch[0];
    const nextChar = s[acronym.length];
    // If followed by a lowercase letter (e.g. "SSOAuth"), keep the last
    // uppercase char as the start of the next camelCase word.
    if (nextChar && /[a-z]/.test(nextChar)) {
      return acronym.slice(0, -1).toLowerCase() + acronym.slice(-1) + s.slice(acronym.length);
    }
    return acronym.toLowerCase() + s.slice(acronym.length);
  }
  return s.charAt(0).toLowerCase() + s.slice(1);
}

/**
 * Suffix `base` until it no longer collides with a reserved type name.
 *
 * Parameter-group type names are derived from the mount and group names, so in
 * languages that prefix the mount they can land on a name a model already owns:
 * mount `AuditLogs` + group `retention` yields `AuditLogsRetention`, which is
 * also the type generated for the `AuditLogsRetention` schema. Where models and
 * group types share one namespace that is a redeclaration error rather than a
 * shadow, so the group types have to step aside.
 *
 * `Group` reads naturally for parameter-group types; the numeric fallback only
 * matters if a schema is literally named `<Mount><Group>Group`. Every emitter
 * that guards its group names uses this, so a group renamed in one language is
 * renamed the same way in the others.
 */
export function avoidReservedTypeName(base: string, reserved: Set<string>): string {
  if (!reserved.has(base)) return base;
  let candidate = `${base}Group`;
  let suffix = 2;
  while (reserved.has(candidate)) candidate = `${base}Group${suffix++}`;
  return candidate;
}
