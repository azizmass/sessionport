/**
 * Words developers use for the same thing: [words in a query, words to look for as well].
 * One way only: "database" finds postgres, but "postgres" does not find mysql.
 */
const RELATED: [string, string][] = [
  ['debug troubleshoot investigate diagnose', 'debug fix troubleshoot investigate diagnose bug root-cause'],
  ['fix repair solve resolve', 'fix solve resolve repair patch bug'],
  ['issue problem bug', 'issue problem bug error failure broken'],
  ['error failure fail exception', 'error failure fail exception crash traceback'],
  ['crash', 'crash segfault panic fatal exception oom'],
  ['database db', 'database db sql postgres postgresql mysql sqlite mongodb mariadb redis prisma'],
  ['sql', 'sql postgres postgresql mysql sqlite query'],
  ['postgres postgresql', 'postgres postgresql psql'],
  ['query', 'query sql select'],
  ['migration migrate', 'migration migrate schema alembic'],
  [
    'connection connect disconnect',
    'connection connect econnrefused econnreset etimedout "connection refused" timeout socket disconnect',
  ],
  ['network', 'network dns socket http proxy timeout'],
  ['timeout', 'timeout etimedout "timed out"'],
  [
    'auth authentication authenticate authorization login signin',
    'auth authentication authorization login oauth jwt token password "sign in" 401',
  ],
  ['permission', 'permission forbidden eacces 403 "access denied"'],
  ['security vulnerability', 'security vulnerability cve xss csrf injection'],
  ['test spec', 'test spec vitest jest pytest playwright'],
  ['deploy release', 'deploy release rollout publish ship'],
  ['ci pipeline', 'ci pipeline workflow "github actions" jenkins'],
  ['container docker', 'container docker dockerfile podman'],
  ['kubernetes k8s', 'kubernetes k8s kubectl helm'],
  ['cloud', 'cloud aws gcp azure'],
  ['refactor cleanup restructure', 'refactor cleanup "clean up" simplify restructure rename extract'],
  ['performance slow optimize speed', 'performance slow optimize latency faster speed bottleneck'],
  ['memory leak', 'memory leak oom heap rss'],
  ['cache', 'cache redis memoize ttl'],
  ['doc documentation readme', 'doc documentation readme changelog'],
  ['api endpoint', 'api endpoint rest graphql openapi route'],
  ['frontend ui', 'frontend ui css react vue svelte component'],
  ['style layout', 'style layout css tailwind'],
  ['backend server', 'backend server express fastapi django'],
  ['dependency package', 'dependency package npm pnpm yarn pip lockfile'],
  ['install setup', 'install setup configure'],
  ['config configuration setting', 'config configuration setting env yaml toml'],
  ['build compile', 'build compile bundle tsc webpack vite'],
  ['type typescript', 'typescript typecheck tsc'],
  ['git', 'git commit branch merge rebase'],
  ['payment billing', 'payment billing stripe invoice checkout subscription'],
  ['email', 'email smtp mail'],
];

/** Rough stem, only good for comparing a word with the table: "debugged" and "debug" -> "debug". */
function stem(word: string): string {
  return word
    .toLowerCase()
    .replace(/(?<=..[^s])s$/, '')
    .replace(/(?<=...)(?:ing|ed|ion|ment)$/, '')
    .replace(/([^aeiouls])\1$/, '$1')
    .replace(/(?<=..)e$/, '');
}

const byStem = new Map<string, string[]>();
for (const [words, related] of RELATED) {
  const terms = [...related.matchAll(/"([^"]+)"|\S+/g)].map((m) => m[1] ?? m[0]);
  for (const word of words.split(' ')) byStem.set(stem(word), terms);
}

/** Other words that point at what `word` is about. Empty for a word the table does not know. */
export function relatedTerms(word: string): string[] {
  const own = stem(word);
  return (byStem.get(own) ?? []).filter((term) => stem(term) !== own);
}
