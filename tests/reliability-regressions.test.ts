import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pino from 'pino';
import { awemeIdFor, createHarness, makeUrl, resolvedVideo, seedHistory, type Harness } from './helpers/queue-fixtures';
import { AppError } from '@shared/errors';
import type { PipelineInput } from '@main/queue/types';
import { DownloadPipeline } from '@main/download/pipeline';
import { Ffprobe } from '@main/media/ffprobe';
import { EMPTY_CAPABILITIES } from '@main/media/capabilities';
import { DEFAULT_CONFIG } from '@shared/config-schema';
import type { ProcessRunner } from '@main/resolve/process-runner';
import { RESOLVE_DEADLINE_MS } from '@main/queue/queue-engine';

let harness: Harness | undefined;
let directory: string | undefined;
afterEach(async () => {
  await harness?.engine.stop();
  harness?.close();
  harness = undefined;
  vi.useRealTimers();
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe('download reliability regressions', () => {
  it('finishes the other nine videos when resolving never returns, with only two retries', async () => {
    vi.useFakeTimers();
    harness = createHarness({ config: { concurrency: 1 } });
    const normal = harness.extractor.resolve.bind(harness.extractor);
    let attempts = 0;
    const abandoned: (() => void)[] = [];
    vi.spyOn(harness.extractor, 'resolve').mockImplementation((url) => {
      if (url !== makeUrl(1)) return normal(url);
      attempts++;
      // Ignore cancellation, then deliver the stale result after the batch ends.
      return new Promise((resolve) => abandoned.push(() => { void normal(url).then(resolve); }));
    });
    harness.engine.addLinks(Array.from({ length: 10 }, (_, i) => makeUrl(i + 1)));
    harness.engine.start();
    await vi.advanceTimersByTimeAsync(RESOLVE_DEADLINE_MS - 1);
    expect(harness.pipeline.processed).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.pipeline.processed).toEqual(Array.from({ length: 9 }, (_, i) => awemeIdFor(i + 2)));
    await vi.runAllTimersAsync();
    await harness.engine.whenIdle();
    expect(attempts).toBe(3);
    const failed = harness.engine.getSnapshot()[0]!;
    expect(failed.status).toBe('failed');
    expect(failed.attemptCount).toBe(3);
    expect(failed.errorDetail).toContain('Resolving timed out');
    expect(failed.nextAttemptAt).toBeNull();
    for (const finish of abandoned) finish();
    await vi.runAllTimersAsync();
    expect(harness.engine.getSnapshot()[0]).toEqual(failed);
    expect(harness.pipeline.processed).toHaveLength(9);
    expect(harness.restart().requeueInterruptedRetries()).toBe(0);
  });

  it('ends the resolving limit once a healthy transfer starts', async () => {
    vi.useFakeTimers();
    harness = createHarness();
    const normal = harness.pipeline.process.bind(harness.pipeline);
    vi.spyOn(harness.pipeline, 'process').mockImplementation(async (input) => {
      for (let bytes = 1; bytes <= 4; bytes++) {
        await new Promise((resolve) => setTimeout(resolve, 30_000));
        input.onProgress({ bytesDone: bytes, bytesTotal: 4, speed: 1, etaMs: 0 });
      }
      return normal(input);
    });
    harness.engine.addLinks([makeUrl(1)]);
    harness.engine.start();
    await vi.runAllTimersAsync();
    await harness.engine.whenIdle();
    expect(harness.engine.getSnapshot()[0]?.status).toBe('completed');
    expect(harness.pipeline.attempts).toHaveLength(1);
  });

  it('applies skip-all only to duplicates, allowing new videos in the same batch', async () => {
    harness = createHarness();
    seedHistory(harness, awemeIdFor(1));
    harness.engine.addLinks([makeUrl(1)], 'same-batch');
    harness.engine.start();
    await harness.engine.whenIdle();
    harness.engine.pause();
    const duplicate = harness.engine.getPendingDuplicates()[0]!;
    harness.engine.resolveDuplicate(duplicate.itemId, 'skip', true);
    harness.engine.addLinks([makeUrl(2)], 'same-batch');
    harness.engine.resume();
    await harness.engine.whenIdle();
    expect(harness.engine.getSnapshot().map((i) => i.status)).toEqual(['skipped', 'completed']);
  });
  it('remembers a cleared library after restart even when its file was moved', async () => {
    harness = createHarness();
    seedHistory(harness, awemeIdFor(1));
    harness.downloads.deleteAllRecords();
    harness.existingFiles.clear();
    harness.restart();
    harness.engine.addLinks([makeUrl(1), makeUrl(2)]);
    harness.engine.start();
    await harness.engine.whenIdle();
    expect(harness.engine.getSnapshot().map((i) => i.status)).toEqual(['skipped', 'completed']);
    expect(harness.pipeline.transfers).toEqual([awemeIdFor(2)]);
  });

  it('frees a worker whose dependency ignores cancellation and rejects late callbacks', async () => {
    harness = createHarness({ engineOverrides: { itemDeadlineMs: 10_000, downloadStallMs: 30 } });
    const normal = harness.pipeline.process.bind(harness.pipeline);
    const abandoned: PipelineInput[] = [];
    vi.spyOn(harness.pipeline, 'process').mockImplementation((input) => {
      if (input.normalized.awemeId !== awemeIdFor(1)) return normal(input);
      abandoned.push(input);
      return new Promise(() => {});
    });
    harness.engine.addLinks([makeUrl(1), makeUrl(2)]);
    harness.engine.start();
    await vi.waitFor(() => expect(harness!.engine.getSnapshot()[1]?.status).toBe('completed'));
    await harness.engine.stop();
    const before = harness.engine.getSnapshot()[0];
    for (const input of abandoned) {
      input.onProgress({ bytesDone: 100, bytesTotal: 100, speed: null, etaMs: 0, processing: true });
      input.onCommitted?.('/late.mp4');
      input.onStage?.('finish', 'started');
    }
    expect(harness.engine.getSnapshot()[0]).toEqual(before);
    expect(harness.ledger.isSettled(awemeIdFor(1))).toBe(false);
  });

  it('does not time out a transfer that keeps making progress', async () => {
    harness = createHarness({ engineOverrides: { itemDeadlineMs: 5_000, downloadStallMs: 100 } });
    const normal = harness.pipeline.process.bind(harness.pipeline);
    vi.spyOn(harness.pipeline, 'process').mockImplementation(async (input) => {
      for (let bytes = 1; bytes <= 8; bytes++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        input.onProgress({ bytesDone: bytes, bytesTotal: 10, speed: 1, etaMs: 1 });
      }
      return normal(input);
    });
    harness.engine.addLinks([makeUrl(1)]);
    harness.engine.start();
    await harness.engine.whenIdle();
    expect(harness.engine.getSnapshot()[0]?.status).toBe('completed');
    expect(harness.pipeline.attempts).toHaveLength(1);
  });

  it('passes the installed ffmpeg to yt-dlp and sharpens with compatibility disabled', async () => {
    directory = mkdtempSync(join(tmpdir(), 'reliability-'));
    const config = { ...DEFAULT_CONFIG, outputDir: directory, forceH264: false,
      sharpen: 'light' as const, colourCorrection: 'off' as const, encodeQuality: 'maximum' as const,
      seoMetadata: false, captions: { ...DEFAULT_CONFIG.captions, mode: 'off' as const } };
    const calls: { command: string; args: readonly string[] }[] = [];
    const runner: ProcessRunner = { run: async (command, args) => {
      calls.push({ command, args });
      const output = command === 'yt-dlp' ? args[args.indexOf('-o') + 1]! : args.at(-1)!;
      if (args[0] !== '-version') writeFileSync(output, Buffer.alloc(command === 'yt-dlp' ? 2048 : 4096));
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
    } };
    const pipeline = new DownloadPipeline({ config: () => config, runner,
      ffprobe: new Ffprobe({ binaryPath: null, runner }), ffmpegPath: () => '/installed tools/ffmpeg.exe',
      ytDlpPath: () => 'yt-dlp', log: pino({ level: 'silent' }),
      capabilities: () => ({ ...EMPTY_CAPABILITIES, encoders: { libopenh264: true } }),
    });
    harness = createHarness({ engineOverrides: { pipeline } });
    harness.engine.addLinks([makeUrl(1)]);
    harness.engine.start();
    await harness.engine.whenIdle();
    expect(harness.engine.getSnapshot()[0]?.status).toBe('completed');
    const download = calls.find((c) => c.command === 'yt-dlp')!.args;
    expect(download[download.indexOf('--ffmpeg-location') + 1]).toBe('/installed tools/ffmpeg.exe');
    expect(download).toContain('--ignore-config');
    expect(download).toContain('--progress');
    const finish = calls.find((c) => c.args.includes('-vf'))!.args;
    expect(finish[finish.indexOf('-vf') + 1]).toContain('unsharp=');
    expect(finish[finish.indexOf('-b:v') + 1]).toBe('18000000');
    expect(harness.downloads.listLibrary().entries[0]?.file_size).toBe(4096);
  });

  /**
   * ffmpeg on disk but refused by Windows ("spawn UNKNOWN"), while yt-dlp still runs.
   * Choosing the picture-only 1080p left the picture and the sound as two files.
   */
  it('takes the stream that already has its sound when Windows will not start ffmpeg', async () => {
    directory = mkdtempSync(join(tmpdir(), 'reliability-'));
    const config = { ...DEFAULT_CONFIG, outputDir: directory, forceH264: false, sharpen: 'off' as const,
      colourCorrection: 'off' as const, captions: { ...DEFAULT_CONFIG.captions, mode: 'off' as const } };
    const formats: string[] = [];
    const runner: ProcessRunner = { run: async (command, args) => {
      if (command !== 'yt-dlp') throw new AppError('EXTRACTOR_FAILED', 'Windows would not start ffmpeg.exe (spawn UNKNOWN)');
      formats.push(args[args.indexOf('-f') + 1]!);
      writeFileSync(args[args.indexOf('-o') + 1]!, Buffer.alloc(2048));
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
    } };
    const stream = resolvedVideo('0').streams[0]!;
    const extractor = { name: 'fake', isAvailable: async () => true, resolve: async (url: string) => ({
      ...resolvedVideo(/\/(\d{15,21})/.exec(url)![1]!),
      streams: [
        { ...stream, id: 'bytevc1_1080p-0', codec: 'h265', hasAudio: false },
        { ...stream, id: 'audio', kind: 'audio' as const, width: null, height: null, codec: 'mp3' },
        { ...stream, id: 'h264_720p-0', width: 720, height: 1280 },
      ],
    }) };
    const pipeline = new DownloadPipeline({ config: () => config, runner,
      ffprobe: new Ffprobe({ binaryPath: null, runner }), ffmpegPath: () => 'ffmpeg.exe',
      ytDlpPath: () => 'yt-dlp', log: pino({ level: 'silent' }), capabilities: () => EMPTY_CAPABILITIES,
    });
    harness = createHarness({ engineOverrides: { pipeline, extractor } });
    harness.engine.addLinks([makeUrl(1)]);
    harness.engine.start();
    await harness.engine.whenIdle();
    expect(formats).toEqual(['h264_720p-0']);
    expect(harness.engine.getSnapshot()[0]?.status).toBe('completed');
  });
});
