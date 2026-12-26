import sharp from 'sharp';
import {
  BrowserRfbPeer,
  BrowserVncRate,
  encodeBrowserVncUpdate,
  RFB_COPY_RECT,
  RFB_TIGHT,
  type BrowserVncQuality,
  type Raster
} from '@myagentroam/browser-vnc';
import {
  BROWSER_FRAME_MAX_BYTES,
  BROWSER_RFB_SCROLL_WINDOW,
  encodeBrowserFrame,
  type BrowserFrame
} from '@myagentroam/protocol';

type Capture = Pick<BrowserFrame, 'viewVersion' | 'width' | 'height'> & {
  png: Buffer;
  scrollY?: number;
};
type Flight = {
  started: number;
  sequence: number;
  view: number;
  final: boolean;
  acknowledged: () => void;
  done: Promise<void>;
};
const SCROLL_FPS = 48;
const WINDOW_ACK_MS = 200;
const WINDOW_WORK_MS = 1000 / 24;
const FAST_SCROLL_STREAK = 4;
const TRANSFER_DEADLINE_MULTIPLIER = 4;

/** One attachment owns one RFB peer, one ordered framebuffer and a single latest capture. */
export class BrowserVncStream {
  private readonly controller = new AbortController();
  private readonly peer: BrowserRfbPeer;
  private readonly rate: BrowserVncRate;
  private version = 0;
  private rasterGeneration = 0;
  private sequence = 0;
  private pending: Capture | undefined;
  private readonly flights: Flight[] = [];
  private allowOverlap = false;
  private busy = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private captureAt = -Infinity;
  private lastOfferAt = -Infinity;
  private motionBurst = 0;
  private movingUntil = -Infinity;
  private sentPng: Buffer | undefined;
  private texture: ReadonlySet<string> = new Set();
  private sentRaster: Raster | undefined;
  private sentVersion = 0;
  private sentScroll: number | undefined;
  private dimensions = { width: 1, height: 1 };
  private wheel = 0;
  private cheapScrolls = 0;
  private readonly lossyTiles = new Map<number, number>();
  private motionReadyAt = -Infinity;
  private motionResize = false;
  private repairAt = Infinity;
  private repair: ReturnType<typeof setTimeout> | undefined;
  private latest: Capture | undefined;

  constructor(
    private readonly options: {
      relay: boolean;
      send: (chunk: Uint8Array, signal: AbortSignal) => Promise<void>;
      handshake: (data: string) => void;
      failed: (code: string) => void;
      changed: (quality: BrowserVncQuality) => void;
      deadlineMs: number;
    }
  ) {
    this.rate = new BrowserVncRate(options.relay);
    this.peer = new BrowserRfbPeer(
      (bytes) => options.handshake(Buffer.from(bytes).toString('base64')),
      () => this.flush()
    );
  }

  get scale() {
    return this.rate.profile.scale;
  }
  get fps() {
    const normal = this.rate.profile.fps;
    return normal === 24 &&
      this.cheapScrolls >= FAST_SCROLL_STREAK &&
      performance.now() < this.movingUntil
      ? SCROLL_FPS
      : normal;
  }
  get quality() {
    return this.rate.profile.quality;
  }

  start() {
    this.peer.start();
  }

  receive(bytes: Buffer) {
    try {
      this.peer.receive(bytes);
    } catch {
      this.fail('BROWSER_INVALID_MESSAGE');
    }
  }

  select(quality: BrowserVncQuality | 'auto') {
    if (this.rate.limit(quality)) this.options.changed(this.quality);
  }

  scroll(dy: number) {
    this.wheel += dy;
  }

  setView(version: number) {
    if (version === this.version) return;
    this.version = version;
    this.resetRaster();
  }

  resetRaster(downscale = false) {
    // Only a confirmed broad-motion update can arm lossy encoding during an
    // adaptive downscale. New tabs, CSS resize and static starts stay lossless.
    this.motionResize =
      downscale && this.motionReadyAt !== -Infinity && performance.now() < this.movingUntil;
    this.rasterGeneration++;
    this.rate.resetMotionPressure();
    this.allowOverlap = false;
    this.cheapScrolls = 0;
    this.wheel = 0;
    if (!this.motionResize) {
      this.lastOfferAt = this.movingUntil = this.motionReadyAt = -Infinity;
    }
    this.pending = this.latest = undefined;
    this.lossyTiles.clear();
    this.repairAt = Infinity;
    this.sentRaster = undefined;
    this.sentPng = undefined;
    this.texture = new Set();
    this.sentScroll = undefined;
    clearTimeout(this.timer);
    clearTimeout(this.repair);
    this.timer = undefined;
    this.repair = undefined;
  }

  offer(capture: Capture) {
    if (this.controller.signal.aborted || capture.viewVersion !== this.version) return;
    // Duplicate compositor samples must not extend a burst. Still enqueue the
    // latest capture: A → B → A may return to A while B is awaiting draw credit.
    if (!this.latest?.png.equals(capture.png)) {
      const now = performance.now();
      // Motion classification depends on captures, not encode/send latency.
      // A busy encoder can take longer than a frame interval at 1080p.
      if (now - this.lastOfferAt < 500) this.movingUntil = now + 500;
      else {
        this.motionBurst++;
        this.allowOverlap = false;
        this.cheapScrolls = 0;
        this.texture = new Set();
        this.rate.resetMotionPressure();
      }
      this.lastOfferAt = now;
    }
    this.latest = this.pending = capture;
    this.flush();
  }

  acknowledge(sequence: number): number | undefined {
    const flight = this.flights[0];
    if (!flight || !flight.final || flight.sequence !== sequence) return;
    this.flights.shift();
    flight.acknowledged();
    return flight.view;
  }

  close() {
    this.controller.abort();
    for (const flight of this.flights.splice(0)) flight.acknowledged();
    clearTimeout(this.deadline);
    this.resetRaster();
  }

  private get windowOpen() {
    return (
      this.allowOverlap &&
      this.peer.supports(BROWSER_RFB_SCROLL_WINDOW) &&
      this.rate.profile.fps >= 12 &&
      performance.now() < this.movingUntil &&
      (!this.flights.length || performance.now() - this.flights[0]!.started < WINDOW_ACK_MS)
    );
  }

  private flush() {
    if (
      this.controller.signal.aborted ||
      this.busy ||
      this.timer ||
      !this.pending ||
      (this.flights.length ? !this.windowOpen || this.flights.length >= 2 : !this.peer.requested)
    )
      return;
    const now = performance.now();
    // Drop an exact ordered duplicate before reserving an encoding slot. Due JPEG
    // repairs must still run even when the source PNG has not changed.
    if (now < this.repairAt && this.sentPng?.equals(this.pending.png)) {
      this.wheel = 0;
      this.sentScroll = this.pending.scrollY;
      this.pending = undefined;
      return;
    }
    const nextMotion =
      now >= this.repairAt || now >= this.movingUntil ? -Infinity : this.motionReadyAt;
    const wait = Math.max(this.captureAt + 1000 / this.fps, nextMotion) - now;
    if (wait > 0 && this.version === this.sentVersion) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, wait);
      this.timer.unref();
      return;
    }
    const capture = this.pending;
    this.pending = undefined;
    this.busy = true;
    const motion = performance.now() < this.movingUntil;
    this.captureAt = performance.now();
    this.deadline = setTimeout(
      () => this.fail('BROWSER_FRAME_TIMEOUT'),
      this.options.deadlineMs
    ).unref();
    void this.sendUpdate(capture, motion)
      .catch(() => this.fail('BROWSER_FRAME_TRANSPORT_FAILED'))
      .finally(() => {
        clearTimeout(this.deadline);
        this.busy = false;
        this.flush();
      });
  }

  private async encodeCapture(capture: Capture, motion: boolean, currentRaster: () => boolean) {
    const { data: rgb, info } = await sharp(capture.png, { limitInputPixels: 1920 * 1080 })
      .toColourspace('srgb')
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (!currentRaster()) return;
    const { width, height } = info;
    const frame = { width, height, rgb };
    const resize = width !== this.dimensions.width || height !== this.dimensions.height;
    const displacement =
      capture.scrollY !== undefined && this.sentScroll !== undefined
        ? capture.scrollY - this.sentScroll || this.wheel
        : this.wheel;
    const scroll = Math.round((displacement * height) / capture.height);
    this.wheel = 0;
    const previous =
      !resize && this.sentVersion === capture.viewVersion ? this.sentRaster : undefined;
    const quality = this.quality;
    const update = await encodeBrowserVncUpdate(frame, previous, {
      resize,
      tight: this.peer.supports(RFB_TIGHT),
      copyRect: this.peer.supports(RFB_COPY_RECT),
      scroll,
      motion,
      texture: this.texture,
      motionPressure: this.rate.motionPressure,
      motionResize: this.motionResize && this.sentVersion === capture.viewVersion,
      ...(previous &&
        this.lossyTiles.size && {
          lossyTiles: this.lossyTiles,
          repairThrough: performance.now()
        }),
      quality,
      ...(this.peer.supportsJpeg && {
        jpeg: (data, size, quality) =>
          sharp(data, { raw: { ...size, channels: 3 } })
            .jpeg({ quality, chromaSubsampling: quality >= 90 ? '4:4:4' : '4:2:0' })
            .toBuffer()
      })
    });
    if (!update) return;
    if (!update.data.length || update.data.length > BROWSER_FRAME_MAX_BYTES)
      throw new Error('Invalid encoded Browser frame size.');
    return { frame, resize, previous, update };
  }

  private async sendUpdate(capture: Capture, motion: boolean) {
    const signal = this.controller.signal;
    const generation = this.rasterGeneration;
    const burst = this.motionBurst;
    const currentRaster = () => !signal.aborted && generation === this.rasterGeneration;
    const speculative = this.flights.length > 0;
    const processingStarted = performance.now();
    const encoded = await this.encodeCapture(capture, motion, currentRaster).catch(() => {
      if (currentRaster()) this.fail('BROWSER_FRAME_ENCODE_FAILED');
    });
    if (!encoded || !currentRaster()) return;
    const { frame, resize, previous, update } = encoded;
    const windowed = this.peer.supports(BROWSER_RFB_SCROLL_WINDOW);
    const lightweight =
      motion &&
      update.copied &&
      !update.motion &&
      !update.lossy &&
      !resize &&
      !this.lossyTiles.size &&
      this.rate.profile.fps >= 12 &&
      update.data.length * 8 * this.fps <= this.rate.motionBudget;
    // An extra credit only covers a small lossless scroll. A broad change or
    // resize may overlap encoding, but must wait for the previous draw to send.
    const prior = this.flights[0];
    const encodedAt = performance.now();
    const overlap =
      prior && lightweight && this.windowOpen && encodedAt - processingStarted <= WINDOW_WORK_MS;
    if (prior && !overlap) {
      await prior.done;
      if (!currentRaster()) return;
    }
    // Credit can return during encoding or while awaiting the prior draw. In
    // either case only discard speculative work for genuinely newer pixels.
    // A regular encode must still make progress under continuous capture.
    if (speculative && !overlap && this.pending && !capture.png.equals(this.pending.png)) return;
    // The preceding ACK can race encoding. Without an outstanding dependency
    // the extra slot no longer applies: wait for a normal framebuffer request.
    if (!overlap && !this.peer.requested) {
      this.pending ??= capture;
      return;
    }
    this.peer.consume();
    const ack = Promise.withResolvers<void>();
    const started = performance.now();
    const current: Flight = {
      started,
      sequence: ++this.sequence,
      view: capture.viewVersion,
      final: false,
      acknowledged: ack.resolve,
      done: ack.promise
    };
    this.flights.push(current);
    // Keep the short stall timeout, but let a large lossless frame make
    // progress on a slow link. One frame can never hold credit indefinitely.
    this.deadline?.refresh();
    const transferDeadline = setTimeout(
      () => this.fail('BROWSER_FRAME_TIMEOUT'),
      this.options.deadlineMs * TRANSFER_DEADLINE_MULTIPLIER
    ).unref();
    let deferred = false;
    const aborted = () => {
      clearTimeout(transferDeadline);
      ack.resolve();
    };
    signal.addEventListener('abort', aborted, { once: true });
    try {
      for (const { bytes, final } of encodeBrowserFrame({
        ...capture,
        data: update.data,
        sequence: current.sequence,
        key: resize
      })) {
        signal.throwIfAborted();
        current.final = final;
        await this.options.send(bytes, signal);
        if (!signal.aborted) this.deadline?.refresh();
      }
      const written = performance.now();
      const work = encodedAt - processingStarted + (written - started);
      const motionBytes = update.motion ? update.data.length - update.repairBytes : 0;
      const observeRate = () => {
        if (!currentRaster()) return;
        // Neither a repair timer nor a duplicate sample is waiting for fresh pixels.
        const superseded = this.pending !== undefined && !capture.png.equals(this.pending.png);
        const changed = this.rate.observe(
          written - started,
          performance.now() - started,
          superseded,
          motionBytes,
          update.motion && !update.repairBytes ? work : undefined
        );
        // A late ACK still measures link cost, not the new burst's texture load.
        if (burst !== this.motionBurst) this.rate.resetMotionPressure();
        if (changed) this.options.changed(this.quality);
      };
      const pipeline = lightweight && this.windowOpen && work <= WINDOW_WORK_MS;
      const observe = () => {
        if (!currentRaster() || burst !== this.motionBurst) return;
        const elapsed = performance.now() - processingStarted;
        const fast =
          lightweight &&
          this.rate.profile.fps === 24 &&
          work <= 1000 / SCROLL_FPS &&
          elapsed <= (windowed ? 2000 : 1000) / SCROLL_FPS &&
          update.data.length * 8 * SCROLL_FPS <= this.rate.motionBudget / 2;
        this.cheapScrolls = fast ? Math.min(FAST_SCROLL_STREAK, this.cheapScrolls + 1) : 0;
        this.allowOverlap =
          windowed && lightweight && work <= WINDOW_WORK_MS && elapsed < WINDOW_ACK_MS;
      };
      if (pipeline) {
        // Transfer the stall timer to this slot. The ordered transport makes
        // the fully written raster the next copy source; a lost ACK is fatal.
        const deadline = this.deadline;
        this.deadline = undefined;
        deferred = true;
        void ack.promise
          .then(() => {
            clearTimeout(deadline);
            clearTimeout(transferDeadline);
            observe();
            observeRate();
            this.flush();
          })
          .catch(() => this.fail('BROWSER_FRAME_TRANSPORT_FAILED'));
      } else {
        await ack.promise;
        observe();
      }
      const confirmed = performance.now();
      if (signal.aborted) return;
      this.dimensions = { width: frame.width, height: frame.height };
      this.sentVersion = capture.viewVersion;
      if (!currentRaster()) return;
      this.sentPng = capture.png;
      if (burst === this.motionBurst) this.texture = update.texture;
      this.sentRaster = frame;
      this.sentScroll = capture.scrollY;
      this.motionResize = false;

      // Pace broad motion by actual encoded bytes. Bounded debt allows a
      // large still/resize/repair to remain responsive and never queues frames.
      this.motionReadyAt = update.motion
        ? started + Math.min(450, (motionBytes * 8_000) / this.rate.motionBudget)
        : -Infinity;
      if (!previous) this.lossyTiles.clear();
      for (const tile of update.restoredTiles) this.lossyTiles.delete(tile);
      const repairAt = Math.max(
        confirmed + 350,
        confirmed + 2_000 / this.fps,
        this.motionReadyAt + 250
      );
      for (const tile of update.lossyTiles) this.lossyTiles.set(tile, repairAt);
      this.scheduleRepair();
      if (!pipeline) observeRate();
    } finally {
      if (!deferred) clearTimeout(transferDeadline);
      signal.removeEventListener('abort', aborted);
    }
  }

  private scheduleRepair() {
    let earliest = Infinity;
    for (const due of this.lossyTiles.values()) earliest = Math.min(earliest, due);
    if (this.repair && this.repairAt === earliest) return;
    clearTimeout(this.repair);
    this.repair = undefined;
    this.repairAt = earliest;
    if (!this.lossyTiles.size) return;
    this.repair = setTimeout(
      () => {
        this.repair = undefined;
        if (!this.latest) return;
        if (performance.now() < this.repairAt) {
          this.scheduleRepair();
          return;
        }
        clearTimeout(this.timer);
        this.timer = undefined;
        this.offer(this.latest);
      },
      Math.max(1, Math.ceil(this.repairAt - performance.now()))
    ).unref();
  }

  private fail(code: string) {
    if (this.controller.signal.aborted) return;
    this.close();
    this.options.failed(code);
  }
}
