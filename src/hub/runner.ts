import { fork, type ChildProcess } from 'child_process';
import { extname } from 'path';
import { fileURLToPath } from 'url';
import type { Jobs } from './jobs.js';

type Args<N extends keyof Jobs> = Parameters<Jobs[N]>[0];
type Result<N extends keyof Jobs> = Awaited<ReturnType<Jobs[N]>>;

interface Options<News> {
  /** Aborting drops the job, or ends the process that runs it. Not for jobs that change sessions. */
  signal?: AbortSignal;
  onNews?: (news: News) => void;
}

interface Job extends Options<never> {
  name: keyof Jobs;
  args: unknown;
  resolve: (result: never) => void;
  reject: (error: Error) => void;
  /** Settles with the job, and never rejects. */
  settled: Promise<void>;
}

/** Same extension as this module, so it also works from the TypeScript sources. */
const JOBS_FILE = fileURLToPath(new URL(`./jobs${extname(import.meta.url)}`, import.meta.url));
/** An idle process is ended: after a large session it can hold more than a gigabyte. */
const IDLE_MS = 10_000;
const CHANGES_SESSIONS = new Set<keyof Jobs>(['import', 'delete', 'restore', 'tags']);

/** Runs jobs one at a time in a child process that is started when there is work. */
export class Runner {
  private child?: ChildProcess;
  private current?: Job;
  private queue: Job[] = [];
  private idle?: NodeJS.Timeout;
  private closed = false;

  run<N extends keyof Jobs>(
    name: N,
    args: Args<N>,
    options: Options<Parameters<Parameters<Jobs[N]>[1] & ((news: never) => void)>[0]> = {},
  ): Promise<Result<N>> {
    const { signal } = options;
    if (this.closed || signal?.aborted) return Promise.reject(new Error('Cancelled'));
    let job: Job | undefined;
    const result = new Promise<Result<N>>((resolve, reject) => {
      job = { ...options, name, args, resolve, reject } as unknown as Job;
    });
    job!.settled = result.then(() => {}, () => {});
    signal?.addEventListener('abort', () => this.cancel(job!), { once: true });
    this.queue.push(job!);
    this.next();
    return result;
  }

  /** Lets a job that changes sessions finish, ends any other, and waits for the process to be gone. */
  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.queue.splice(0)) job.reject(new Error('The hub is closing'));
    clearTimeout(this.idle);
    if (this.current && CHANGES_SESSIONS.has(this.current.name)) await this.current.settled;
    const { child } = this;
    if (!child) return;
    const gone = new Promise((done) => child.once('exit', done));
    child.kill('SIGKILL');
    await gone;
  }

  private cancel(job: Job): void {
    const waiting = this.queue.indexOf(job);
    if (waiting >= 0) this.queue.splice(waiting, 1);
    else if (this.current === job) this.child?.kill('SIGKILL');
    job.reject(new Error('Cancelled'));
  }

  private next(): void {
    if (this.current) return;
    const job = (this.current = this.queue.shift());
    clearTimeout(this.idle);
    if (!job) {
      this.idle = setTimeout(() => {
        this.child?.kill('SIGKILL');
        this.child = undefined;
      }, IDLE_MS);
      this.idle.unref();
      return;
    }
    this.child ??= this.start();
    this.child.send({ name: job.name, args: job.args });
  }

  private start(): ChildProcess {
    const child = fork(JOBS_FILE, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' });
    child.on('message', (message: { news?: never; result?: never; error?: string }) => {
      const job = this.current;
      if (!job) return;
      if ('news' in message) return job.onNews?.(message.news!);
      this.current = undefined;
      if (message.error === undefined) job.resolve(message.result!);
      else job.reject(new Error(message.error));
      if (!this.closed) this.next();
    });
    const ended = () => {
      if (this.child !== child) return;
      this.child = undefined;
      const job = this.current;
      this.current = undefined;
      job?.reject(new Error('The process reading the sessions ended. A session may be too large to read.'));
      if (!this.closed && this.queue.length) this.next();
    };
    child.on('exit', ended);
    child.on('error', ended);
    return child;
  }
}
