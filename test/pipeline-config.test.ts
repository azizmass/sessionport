import { homedir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, parseConfig } from '../src/pipeline/config.js';
import { importerNames, registerPlugin, rendererNames, sourceNames } from '../src/tools.js';

const FILE = '/work/sessionport.yaml';
const parse = (text: string) => parseConfig(text, FILE);

/** The problems, without the file name. */
function problems(text: string): string[] {
  try {
    parse(text);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return (err as Error).message.split('\n').map((line) => {
      expect(line.startsWith(`${FILE}:`)).toBe(true);
      return line.slice(FILE.length + 1);
    });
  }
  throw new Error('expected a ConfigError');
}

const exporting = (step: string) => `sources:\n  - tool: claude\n    export:\n      - ${step}\n`;
const pushing = (endpoint: string) => `sync:\n  push:\n    endpoint: ${JSON.stringify(endpoint)}\n`;

const EXAMPLE = `# sessionport.yaml
sources:
  - tool: claude
    export:
      - to: markdown
        dir: ./docs
      - to: json
        dir: ./data
  - tool: opencode
    import:
      - from: claude
        mode: compacted

sync:
  push:
    endpoint: s3://my-bucket/sessions
  schedule: daily
`;

afterEach(() => {
  vi.useRealTimers();
});

describe('parseConfig', () => {
  it('reads the example of the issue', () => {
    expect(parse(EXAMPLE)).toEqual({
      sources: [
        {
          tool: 'claude',
          export: [
            { to: 'markdown', dir: '/work/docs', mode: 'as-is' },
            { to: 'json', dir: '/work/data', mode: 'as-is' },
          ],
          import: [],
        },
        { tool: 'opencode', export: [], import: [{ from: 'claude', mode: 'compacted' }] },
      ],
      sync: { push: { endpoint: 's3://my-bucket/sessions' }, schedule: 'daily' },
    });
  });

  it('accepts a push without sources, and a schedule with steps', () => {
    expect(parse('sync: { push: { endpoint: "file:///backup", encrypt: true } }')).toEqual({
      sources: [],
      sync: { push: { endpoint: 'file:///backup', encrypt: true } },
    });
    expect(parse(`${exporting('{ to: json, dir: x }')}sync: { schedule: weekly }`).sync).toEqual({ schedule: 'weekly' });
  });

  it.each([
    ['"~"', homedir()],
    ['~/out', join(homedir(), 'out')],
    ['~other', '/work/~other'],
    ['/abs', '/abs'],
    ['../up', '/up'],
  ])('resolves dir %s', (dir, want) => {
    expect(parse(exporting(`{ to: json, dir: ${dir} }`)).sources[0].export[0].dir).toBe(want);
  });

  it('reads since as local midnight, or as days before the time of the call', () => {
    const since = (value: string) => parse(exporting(`{ to: json, dir: x, since: ${value} }`)).sources[0].export[0].since!;
    expect(since('2024-02-29')()).toBe(new Date(2024, 1, 29).getTime());

    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 10));
    const week = since('7d');
    const day = 24 * 60 * 60 * 1000;
    expect(week()).toBe(Date.now() - 7 * day);
    vi.setSystemTime(new Date(2026, 5, 10));
    expect(week()).toBe(Date.now() - 7 * day);
  });

  it.each(['2023-02-29', '2024-13-01', '2024-1-1', '0d', '-1d', '7', 'yesterday'])('rejects since %s', (value) => {
    expect(problems(exporting(`{ to: json, dir: x, since: ${value} }`))).toEqual([
      '4:36  sources[0].export[0].since: expected a real date (YYYY-MM-DD) or a number of days such as 7d',
    ]);
  });

  it('lists every problem at once, in file order', () => {
    expect(
      problems(`sources:
  - tool: nope
    import:
      - from: nope
        mode: tiny
      - from: codex
        since: never
    extra: 1
  - tool: claude
    export:
      - to: word
      - dir: ""
        to: json
  - tool: codex
sync:
  schedule: yearly
  push:
    encrypt: yes
other: 1
`),
    ).toEqual([
      `2:11  sources[0].tool: unknown name "nope", expected one of: ${importerNames().join(', ')}`,
      `4:15  sources[0].import[0].from: unknown name "nope", expected one of: ${sourceNames().join(', ')}`,
      '4:15  sources[0].import[0].from: expected a tool other than the one imported into',
      '5:15  sources[0].import[0].mode: expected as-is or compacted',
      '7:16  sources[0].import[1].since: expected a real date (YYYY-MM-DD) or a number of days such as 7d',
      '8:5  sources[0].extra: unknown key, expected one of: tool, export, import',
      '11:9  sources[1].export[0].dir: missing, expected a folder path (write "~" in quotes for the home folder)',
      `11:13  sources[1].export[0].to: unknown name "word", expected one of: ${rendererNames().join(', ')}`,
      '12:14  sources[1].export[1].dir: expected a folder path (write "~" in quotes for the home folder)',
      '14:5  sources[2]: expected at least one export or import step',
      '16:13  sync.schedule: expected hourly, daily or weekly',
      '18:5  sync.push.endpoint: missing, expected an address such as s3://my-bucket/sessions',
      '18:14  sync.push.encrypt: expected true or false',
      '19:1  other: unknown key, expected one of: sources, sync',
    ]);
  });

  it('points at unknown keys at every level', () => {
    expect(
      problems(`sources:
  - tool: claude
    export: [{ to: json, dir: x, a: 1 }]
    import:
      - from: codex
        b: 1
sync:
  c: 1
  push:
    endpoint: gs://bucket
    "d e": 1
`).map((line) => line.replace(/ unknown key.*/, '')),
    ).toEqual([
      '3:34  sources[0].export[0].a:',
      '6:9  sources[0].import[0].b:',
      '8:3  sync.c:',
      '11:5  sync.push["d e"]:',
    ]);
  });

  it('rejects a tool that cannot do what is asked, and importing a tool into itself', () => {
    expect(problems('sources:\n  - tool: cursor\n    import:\n      - from: claude\n')).toEqual([
      `2:11  sources[0].tool: cursor does not support import, expected one of: ${importerNames().join(', ')}`,
    ]);
    expect(problems('sources:\n  - tool: codex\n    import:\n      - from: codex\n')).toEqual([
      '4:15  sources[0].import[0].from: expected a tool other than the one imported into',
    ]);
  });

  it('knows names registered by a plugin after this module loaded', () => {
    const config = exporting('{ to: late, dir: x }');
    expect(problems(config)[0]).toContain('unknown name "late"');
    registerPlugin({ name: 'late', renderers: [{ target: 'late', extension: 'txt', render: () => '' }] });
    expect(parse(config).sources[0].export[0].to).toBe('late');
  });

  it('needs something to do', () => {
    const message = 'nothing to do, expected at least one source with a step, or sync.push';
    expect(problems('sources: []')).toEqual([`1:1  ${message}`]);
    expect(problems('# c\nsync:\n  schedule: daily\n')).toEqual([`2:1  ${message}`]);
    expect(problems('sources:\n  - tool: claude\n    export: []\n')).toEqual([
      '2:5  sources[0]: expected at least one export or import step',
    ]);
  });

  it('says what is expected when a value has the wrong type', () => {
    expect(problems('sources:\n  tool: claude\n')).toEqual(['2:3  sources: expected a list of sources']);
    expect(problems('sources:\n  - claude\n')).toEqual(['2:5  sources[0]: expected a mapping with: tool, export, import']);
    expect(problems('sources:\n  - tool: claude\n    export:\n')[0]).toMatch(/^3:\d+  sources\[0\]\.export: expected a list of steps$/);
    expect(problems('sources:\n  - export: [{ to: json, dir: x }]\n')).toEqual([
      '2:5  sources[0].tool: missing, expected a tool name',
    ]);
  });

  it.each(['file:///mnt/a@b', 'gs://bucket', 'https://host:8443/x', 'http://localhost:9000/x', 'file:///backup'])(
    'accepts endpoint %s',
    (endpoint) => {
      expect(parse(pushing(endpoint)).sync?.push?.endpoint).toBe(endpoint);
    },
  );

  it.each([
    ['ftp://host/hunter2', 'starting with s3://'],
    ['hunter2', 'starting with s3://'],
    ['s3://key:hunter2@bucket', 'read from the environment'],
    ['https://hunter2@host/x', 'read from the environment'],
    ['https:///me:hunter2@host/x', 'read from the environment'],
    ['ftp://me:hunter2@host', 'read from the environment'],
    ['https://host/x?sig=hunter2', 'read from the environment'],
    ['https://host/x#hunter2', 'read from the environment'],
    ['https://me:hunter2/x@host', 'read from the environment'],
    ['s3:///hunter2', 'expected a valid address'],
  ])('rejects endpoint %s without repeating it', (endpoint, message) => {
    const text = problems(pushing(endpoint)).join('\n');
    expect(text).toMatch(/^3:15  sync\.push\.endpoint: /);
    expect(text).toContain(message);
    expect(text).not.toContain('hunter2');
  });

  it('reports YAML errors, duplicate keys and warnings with their place', () => {
    expect(problems('sources:\n  - tool: "claude\n')[0]).toMatch(/^\d+:\d+  Missing closing "quote/);
    const duplicate = problems(`${exporting('{ to: json, dir: x }')}sources: 1\n`);
    expect(duplicate[0]).toBe('5:1  Map keys must be unique');
    expect(duplicate[1]).toBe('5:10  sources: expected a list of sources');
    expect(problems(exporting('{ to: !odd json, dir: x }'))).toEqual(['4:15  Unresolved tag']);
    for (const value of ['"s3://me:hunter2@b"', '*hunter2', '!hunter2 s3://b', '|hunter2']) {
      expect(problems(`sync:\n  push:\n    endpoint: ${value}\n`).join()).not.toContain('hunter2');
    }
  });

  it('follows aliases when it looks for the place', () => {
    const text = `sources:
  - tool: claude
    export: &steps
      - { to: json, dir: x, mode: tiny }
  - tool: codex
    export: *steps
`;
    expect(problems(text)).toEqual([
      '4:35  sources[0].export[0].mode: expected as-is or compacted',
      '4:35  sources[1].export[0].mode: expected as-is or compacted',
    ]);
  });

  it('fails cleanly on files that are not a config at all', () => {
    const empty = '1:1  the file is empty, expected a mapping with: sources, sync';
    expect(problems('')).toEqual([empty]);
    expect(problems('# only a comment\n')).toHaveLength(1);
    expect(problems('- a\n')).toEqual(['1:1  expected a mapping with: sources, sync']);
    expect(problems('hello')).toEqual(['1:1  expected a mapping with: sources, sync']);
    expect(problems('sources: *gone\n')[0]).toMatch(/^1:\d+  /);
    expect(problems('['.repeat(20000)).length).toBeGreaterThan(0);

    const bomb = ['a: &a [x, x, x, x, x, x, x, x, x, x]'];
    for (const [from, to] of ['ab', 'bc', 'cd', 'de', 'ef']) {
      bomb.push(`${to}: &${to} [${Array(10).fill(`*${from}`).join(', ')}]`);
    }
    expect(problems(bomb.join('\n'))[0]).toMatch(/^1:1  cannot read this YAML: Excessive alias count/);
    expect(problems('sources: &s\n  - tool: claude\n    export: *s\n').length).toBeGreaterThan(0);
  });
});
