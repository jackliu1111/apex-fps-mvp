// Owns task lifetime only. Review navigation and human decisions live elsewhere.
import { DEFAULT_MODEL } from './model-registry.mjs';

export function createAnalysisQueue({ prepare, analyze, onPrepared = async () => {}, onChange = () => {}, onCandidates = () => {}, release = () => {} }) {
  const records = [], waiters = [], jobs = new Map(), generations = new Map(), prepared = new Set();
  let running = false, preparations = 0, disposed = false, paused = false;
  const get = (id) => records.find((record) => record.id === id);
  const emit = (record) => onChange(record);
  const stopped = () => new DOMException('分析已停止', 'AbortError');
  function settle() {
    if (!running && preparations === 0 && (paused || !records.some((record) => record.status === 'queued'))) {
      for (const resolve of waiters.splice(0)) resolve();
    }
  }
  function begin(record) {
    const generation = (generations.get(record.id) || 0) + 1;
    generations.set(record.id, generation);
    const controller = new AbortController();
    jobs.set(record.id, controller);
    return { controller, current: () => generations.get(record.id) === generation && records.includes(record) };
  }
  async function pump() {
    if (running || disposed || paused) return;
    running = true;
    try {
      let record;
      while (!disposed && !paused && (record = records.find((item) => item.status === 'queued'))) {
        const { controller, current } = begin(record);
        if (record.alignment != null) record.alignment = null;
        record.phase = null; record.status = 'analyzing';
        let emitted = false;
        const notify = () => { emitted = true; emit(record); };
        try {
          const task = analyze(record, {
            signal: controller.signal,
            publish(candidates, progress = {}) {
              if (controller.signal.aborted || !current()) return;
              record.candidates = candidates; Object.assign(record, progress);
              onCandidates(record, candidates); notify();
            },
            progress(update) { if (!controller.signal.aborted && current()) { Object.assign(record, update); notify(); } },
          });
          if (!emitted && !controller.signal.aborted && current()) notify();
          await task;
          if (current()) {
            if (!controller.signal.aborted) {
              if (record.alignment != null) record.alignment = null;
              // A successful offline pass supersedes the prior live coverage.
              if (record.partialCoverage != null) {
                record.partialCoverage = false;
                record.coveredSeconds = record.duration;
                record.coverageRatio = 1;
              }
            }
            record.status = controller.signal.aborted ? 'stopped' : 'complete';
          }
        } catch (error) {
          if (current()) { record.status = controller.signal.aborted ? 'stopped' : 'failed'; record.error = controller.signal.aborted ? null : error.message || String(error); }
        }
        if (current()) { jobs.delete(record.id); emit(record); }
      }
    } finally { running = false; settle(); }
  }
  async function prepareOne(record, { autoAnalyze = true } = {}) {
    const { controller, current } = begin(record);
    preparations++;
    try {
      const media = prepared.has(record.id) ? {} : await prepare(record, { signal: controller.signal });
      if (!current() || controller.signal.aborted) { media?.input?.dispose(); return; }
      Object.assign(record, media); prepared.add(record.id);
      await onPrepared(record);
      if (!current() || controller.signal.aborted) return;
      jobs.delete(record.id);
      record.status = autoAnalyze ? 'queued' : 'unanalyzed';
      emit(record);
      if (autoAnalyze) void pump();
    } catch (error) {
      if (current()) { record.status = controller.signal.aborted ? 'stopped' : 'failed'; record.error = controller.signal.aborted ? null : error.message || String(error); emit(record); }
    } finally {
      if (current() && jobs.get(record.id) === controller) jobs.delete(record.id);
      preparations--; settle();
    }
  }
  const queue = {
    records, get,
    async importFiles(files, options = {}, allocateId = () => crypto.randomUUID()) {
      if (disposed) throw new Error('录像分析已关闭');
      const autoAnalyze = options.autoAnalyze !== false;
      const added = [...files].map((file) => ({ id: allocateId(), file, model: options.model || DEFAULT_MODEL, threshold: options.threshold ?? 0.2, status: 'preparing', error: null, candidates: [], processedUntil: 0, windows: 0, frontier: -Infinity }));
      records.push(...added); added.forEach(emit);
      await Promise.all(added.map((record) => prepareOne(record, { autoAnalyze })));
      return added;
    },
    async importPrecomputed(file, precomputed = {}, existingId) {
      if (disposed) throw new Error('录像分析已关闭');
      const existing = existingId === undefined ? null : get(existingId);
      if (existingId !== undefined && !prepared.has(existingId)) throw new Error('录像尚未就绪');
      const record = existing || {
        id: crypto.randomUUID(),
        file,
        model: precomputed.model || DEFAULT_MODEL,
        threshold: precomputed.threshold ?? 0.2,
        status: 'preparing',
        error: null,
        candidates: [],
        processedUntil: 0,
        windows: 0,
        frontier: -Infinity,
      };
      if (existing) {
        jobs.get(record.id)?.abort(stopped());
        record.phase = null; record.status = 'preparing'; emit(record);
      } else {
        records.push(record); emit(record);
      }
      const { controller, current } = begin(record);
      preparations++;
      try {
        if (!existing) {
          const media = await prepare(record, { signal: controller.signal });
          if (!current() || controller.signal.aborted) { media?.input?.dispose(); return record; }
          Object.assign(record, media); prepared.add(record.id);
          await onPrepared(record);
        }
        if (!current() || controller.signal.aborted) return record;
        if (typeof precomputed.apply === 'function') await precomputed.apply(record);
        if (!current() || controller.signal.aborted) return record;
        let coveredSeconds = record.duration;
        let isPartial = record.partialCoverage === true;
        if (record.duration > 0 && Array.isArray(record.windowScores) && record.windowScores.length > 0) {
          const intervals = record.windowScores
            .map((w) => [Math.max(0, Math.min(record.duration, Number(w?.start) || 0)), Math.max(0, Math.min(record.duration, Number(w?.end) || 0))])
            .filter(([s, e]) => e > s)
            .sort((a, b) => a[0] - b[0]);
          let union = 0;
          if (intervals.length) {
            let [cs, ce] = intervals[0];
            for (let i = 1; i < intervals.length; i++) {
              const [s, e] = intervals[i];
              if (s <= ce + 1e-3) ce = Math.max(ce, e);
              else { union += ce - cs; cs = s; ce = e; }
            }
            union += ce - cs;
          }
          coveredSeconds = Math.min(record.duration, union);
          const fullThreshold = record.duration - Math.min(10, record.duration * 0.1);
          if (coveredSeconds < fullThreshold) isPartial = true;
        } else if (Number.isFinite(record.coveredSeconds)) {
          coveredSeconds = Math.max(0, Math.min(record.duration || 0, record.coveredSeconds));
        }

        record.error = null;
        if (isPartial) {
          record.status = 'unanalyzed';
          record.processedUntil = coveredSeconds;
          record.frontier = coveredSeconds;
          record.partialCoverage = true;
          record.coverageRatio = record.duration > 0 ? Math.min(1, coveredSeconds / record.duration) : 0;
        } else {
          record.status = 'complete';
          record.processedUntil = record.duration;
          record.frontier = Infinity;
          record.partialCoverage = false;
          record.coverageRatio = 1;
        }
        jobs.delete(record.id);
        onCandidates(record, record.candidates);
        emit(record);
        return record;
      } catch (error) {
        if (current()) { record.status = controller.signal.aborted ? 'stopped' : 'failed'; record.error = controller.signal.aborted ? null : error.message || String(error); emit(record); }
        throw error;
      } finally {
        if (current() && jobs.get(record.id) === controller) jobs.delete(record.id);
        preparations--; settle();
      }
    },
    pause() { paused = true; settle(); },
    resume() { paused = false; void pump(); },
    get paused() { return paused; },
    stop(id) {
      const record = get(id);
      if (!record || !['preparing', 'queued', 'analyzing'].includes(record.status)) return false;
      jobs.get(id)?.abort(stopped());
      record.status = 'stopped'; emit(record); settle(); return true;
    },
    async start(id, options = {}) {
      const record = get(id);
      if (!record || disposed || record.status !== 'unanalyzed') return false;
      return queue.retry(id, options);
    },
    async retry(id, options = {}) {
      const record = get(id);
      if (!record || disposed || !['unanalyzed', 'stopped', 'failed', 'complete'].includes(record.status)) return false;
      generations.set(id, (generations.get(id) || 0) + 1);
      jobs.get(id)?.abort(stopped()); jobs.delete(id);
      record.model = options.model || record.model; record.threshold = options.threshold ?? record.threshold; record.error = null;
      record.processedUntil = 0; record.windows = 0; record.frontier = -Infinity;
      if (record.alignment != null) record.alignment = null;
      record.phase = null; record.status = 'preparing'; emit(record); await prepareOne(record);
      return true;
    },
    remove(id) {
      const record = get(id);
      if (!record || ['preparing', 'analyzing'].includes(record.status) || jobs.has(id)) return false;
      records.splice(records.indexOf(record), 1); generations.delete(id); prepared.delete(id);
      record.input?.dispose(); settle(); return true;
    },
    whenIdle() { return new Promise((resolve) => { waiters.push(resolve); settle(); }); },
    async dispose() {
      disposed = true;
      for (const record of records) queue.stop(record.id);
      await queue.whenIdle();
      release();
      for (const record of records) record.input?.dispose();
    },
  };
  return queue;
}
