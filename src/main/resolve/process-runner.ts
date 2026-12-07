import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename } from 'node:path';
import { AppError } from '@shared/errors';

export interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

export interface RunOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxBufferBytes?: number;
  /**
   * Working directory for the child.
   *
   * Added for one specific reason: ffmpeg's `subtitles` filter takes its
   * filename *inside* a filter graph, where `:` separates options, `,` chains
   * filters and `\` escapes — so a Windows path like
   * `C:\Users\ammar laptops\Videos\a.ass` has to be rewritten into something
   * unrecognisable, and every published recipe for doing so disagrees with the
   * others. Running ffmpeg from the directory the file is in and passing a bare
   * ASCII filename sidesteps the entire problem rather than solving it three
   * quarters of the way.
   */
  readonly cwd?: string;
  /**
   * Called with each chunk of stdout as it arrives, for processes that report
   * progress while they run. Output is still buffered and returned as usual.
   */
  readonly onStdout?: (chunk: string) => void;
}

/**
 * Spawning a sidecar, behind an interface.
 *
 * Injected rather than imported so the extractor suite can run against
 * recorded yt-dlp JSON. That matters more than usual here: TikTok is
 * unreachable from CI, and an extractor that can only be tested against the
 * live site is an extractor that stops being tested.
 */
export interface ProcessRunner {
  run(command: string, args: readonly string[], options?: RunOptions): Promise<ProcessResult>;
}

export class ChildProcessRunner implements ProcessRunner {
  /**
   * Deliberately not execFile: it rejects on a non-zero exit, discarding the
   * stderr that says *why*. yt-dlp communicates every interesting failure that
   * way, and the classifier needs the text to pick the right taxonomy code.
   */
  async run(command: string, args: readonly string[], options: RunOptions = {}): Promise<ProcessResult> {
    const timeoutMs = options.timeoutMs ?? 60_000;
    const maxBuffer = options.maxBufferBytes ?? 64 * 1024 * 1024;

    /**
     * Nothing is started once the signal has already been raised.
     *
     * `addEventListener('abort', …)` on a signal that is *already* aborted
     * never fires — that is how AbortSignal works — so without this check the
     * process below was spawned with nothing left that could ever kill it, and
     * ran until its own timeout instead. That is not theoretical: resolution
     * tries three routes in turn and the download tries three more, each a
     * separate `run`. Abort during the first, and the remaining five were each
     * started fresh and left to run out the clock, so an item the watchdog had
     * given up on carried on occupying the queue for many minutes afterwards —
     * silently, because as far as the engine was concerned it had already
     * moved on.
     */
    if (options.signal?.aborted) {
      throw new AppError('CANCELLED', `${basename(command)} was stopped before it finished`);
    }

    // Never the app's own working folder: started at login it is C:\Windows\System32,
    // and yt-dlp writes its format-test scratch file into the working folder on Windows.
    const child = await start(command, args, options.cwd ?? tmpdir(), options.signal);

    return new Promise<ProcessResult>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let timedOut = false;
      let settled = false;

      const terminate = (): void => {
        // Windows yt-dlp launches child processes (including ffmpeg). Killing
        // only the parent leaves those running and holding stdout open.
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true, stdio: 'ignore',
          });
          killer.on('error', () => child.kill('SIGKILL'));
          killer.on('exit', (code) => { if (code !== 0) child.kill('SIGKILL'); });
        } else {
          child.kill('SIGKILL');
        }
        child.stdout.destroy();
        child.stderr.destroy();
      };

      const finish = (result: ProcessResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        reject(err);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminate();
        // A timeout must settle even if a descendant never closes its pipes.
        finish({ stdout, stderr, exitCode: null, timedOut: true });
      }, timeoutMs);

      const onAbort = (): void => {
        terminate();
        /**
         * The program's name, not the path it was installed to.
         *
         * This read as `C:\Users\...\resources\bin\win32-x64\yt-dlp.exe
         * cancelled`, which looks like a message about a file rather than about
         * a download that was stopped — and sent at least one person looking
         * for a problem with the folder it named.
         */
        fail(new AppError('CANCELLED', `${basename(command)} was stopped before it finished`));
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      // Starting is awaited, so the stop may already have come and gone; the listener above won't fire for it.
      if (options.signal?.aborted) onAbort();

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        if (settled) return;
        stdoutBytes += Buffer.byteLength(chunk);
        // Guard against a runaway process filling memory; a truncated payload
        // fails JSON parsing loudly rather than being half-trusted.
        if (stdoutBytes > maxBuffer) {
          terminate();
          fail(new AppError('EXTRACTOR_FAILED', `${command} produced more than ${maxBuffer} bytes of output`));
          return;
        }
        stdout += chunk;
        options.onStdout?.(chunk);
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        // stderr is bounded separately: it is only ever read for diagnostics.
        if (stderr.length < 64_000) stderr += chunk;
      });

      child.on('error', (err) => {
        fail(
          new AppError(
            'EXTRACTOR_FAILED',
            `could not run ${command}: ${err instanceof Error ? err.message : String(err)}`,
            { cause: err },
          ),
        );
      });

      child.on('close', (exitCode) => finish({ stdout, stderr, exitCode, timedOut }));
    });
  }
}

/**
 * Start the program, trying twice more if Windows refuses.
 *
 * Node throws (not emits) for Windows errors it has no name for, as "spawn UNKNOWN":
 * low memory and an antivirus holding the .exe are the usual causes, and both pass.
 */
async function start(command: string, args: readonly string[], cwd: string, signal?: AbortSignal): Promise<ChildProcessWithoutNullStreams> {
  for (let attempt = 1; ; attempt++) {
    try {
      return spawn(command, [...args], { windowsHide: true, cwd });
    } catch (err) {
      if (attempt === 3 || signal?.aborted) {
        throw new AppError(
          'EXTRACTOR_FAILED',
          `Windows would not start ${basename(command)} (${err instanceof Error ? err.message : String(err)})`,
          { cause: err },
        );
      }
      await new Promise((r) => setTimeout(r, attempt * 1_500));
    }
  }
}
