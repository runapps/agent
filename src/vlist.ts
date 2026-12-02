// A virtual list for the transcript: rows are built on first view and
// only the rows around the viewport are in the DOM (react-virtuoso's job
// in the harness app, done here with spacers and measured heights).
// Rows keep their element once built, so a card's open state and a live
// row's updates survive leaving and re-entering the window.

export interface VRow {
  /** Builds the row's element once; later calls return the same one. */
  render(): HTMLElement;
  /** Set by the list: the element once built. */
  el?: HTMLElement | null;
  /** Measured (or estimated) height, kept across detach. */
  height?: number;
}

export interface VListOptions {
  /** Height assumed for a row not yet measured. */
  estimate?: number;
  /** Pixels rendered beyond the viewport on each side. */
  overscan?: number;
  /** Class of the wrapper around each row. */
  rowClass?: string;
  /** Within this distance of the bottom (after the user scrolls) the list follows new output again. Default 2. */
  followWithin?: number;
  /** Called when the list starts or stops following the bottom (a "jump to the end" button shows while it does not). */
  onFollow?: (following: boolean) => void;
}

export class VirtualList {
  readonly rows: VRow[] = [];
  private _follow = true;
  private readonly onFollow?: (following: boolean) => void;
  /** Whether the list sticks to the bottom as rows grow (true until the user scrolls up). */
  get follow(): boolean { return this._follow; }
  set follow(v: boolean) { if (v === this._follow) return; this._follow = v; this.onFollow?.(v); }
  private readonly top: HTMLElement;
  private readonly win: HTMLElement;
  private readonly bottom: HTMLElement;
  private readonly wrappers = new Map<VRow, HTMLElement>();
  private readonly ro: ResizeObserver | null;
  private readonly estimate: number;
  private readonly overscan: number;
  private readonly rowClass: string;
  private readonly followWithin: number;
  private offsets: number[] = [];
  private first = 0;
  private last = -1;
  private frame: number | null = null;
  private disposed = false;
  /** scrollTop the list itself last set; a scroll event landing there is not the user's. */
  private expectedTop = -1;
  /** An element the user just clicked (a summary being opened): kept where it is on screen while rows resize. */
  private pinned: { el: Element; offset: number; until: number } | null = null;
  private lastTop = 0;

  constructor(readonly scroller: HTMLElement, readonly inner: HTMLElement, opts: VListOptions = {}) {
    this.estimate = opts.estimate ?? 96;
    this.overscan = opts.overscan ?? 400;
    this.rowClass = opts.rowClass ?? "";
    this.followWithin = opts.followWithin ?? 2;
    this.onFollow = opts.onFollow;
    this.top = document.createElement("div");
    this.win = document.createElement("div");
    this.bottom = document.createElement("div");
    inner.append(this.top, this.win, this.bottom);
    scroller.style.overflowAnchor = "none";
    scroller.addEventListener("scroll", this.onScroll, { passive: true });
    // A wheel or finger moving up is the user leaving the bottom: stop following at once, before any layout can snap back.
    scroller.addEventListener("wheel", this.onWheel, { passive: true });
    scroller.addEventListener("touchstart", this.onTouch, { passive: true });
    this.ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => this.schedule());
    if (this.ro) this.ro.observe(scroller);
  }

  private onScroll = () => {
    const s = this.scroller;
    const top = s.scrollTop;
    const ours = this.expectedTop >= 0 && Math.abs(top - this.expectedTop) <= 1;
    this.expectedTop = -1;
    if (!ours) {
      this.pinned = null;
      // At the bottom first: content that shrinks (a sent composer, an answered card) pulls scrollTop down
      // to the new end, which is not the user leaving it. Leaving is a move up that ends above the end.
      const atBottom = s.scrollHeight - top - s.clientHeight <= this.followWithin;
      if (atBottom) this.follow = true;
      else if (top < this.lastTop - 0.5) this.follow = false;
    }
    this.lastTop = top;
    this.schedule();
  };
  // A wheel up only leaves the bottom when there is somewhere to go.
  private onWheel = (e: WheelEvent) => { this.pinned = null; if (e.deltaY < 0 && this.scroller.scrollTop > 0) this.follow = false; };
  private touchY = 0;
  private onTouch = (e: TouchEvent) => {
    this.touchY = e.touches[0]?.clientY ?? 0;
    const move = (ev: TouchEvent) => { const y = ev.touches[0]?.clientY ?? 0; if (y > this.touchY + 2 && this.scroller.scrollTop > 0) this.follow = false; };
    const end = () => { this.scroller.removeEventListener("touchmove", move); this.scroller.removeEventListener("touchend", end); this.scroller.removeEventListener("touchcancel", end); };
    this.scroller.addEventListener("touchmove", move, { passive: true });
    this.scroller.addEventListener("touchend", end, { passive: true });
    this.scroller.addEventListener("touchcancel", end, { passive: true });
  };
  private setTop(v: number): void {
    const s = this.scroller;
    if (Math.abs(s.scrollTop - v) <= 0.5) return;
    this.expectedTop = v;
    s.scrollTop = v;
    this.lastTop = s.scrollTop;
  }

  get length(): number { return this.rows.length; }

  push(row: VRow): void {
    row.height ??= this.estimate;
    this.rows.push(row);
    this.schedule();
  }

  /** Removes a row (its element is dropped from the DOM if shown). */
  remove(row: VRow): void {
    const i = this.rows.indexOf(row);
    if (i < 0) return;
    this.rows.splice(i, 1);
    this.detach(row);
    // Indices after it moved: rebuild the window instead of trusting first/last.
    this.first = 0; this.last = -1;
    this.schedule();
  }

  clear(): void {
    for (const r of this.rows) this.detach(r);
    this.rows.length = 0;
    this.offsets = [];
    this.first = 0;
    this.last = -1;
    this.follow = true;
    this.win.replaceChildren();
    this.top.style.height = this.bottom.style.height = "0px";
  }

  /**
   * Puts row `i` at the top of the view and stops following the bottom. The
   * rows above it are measured as they come into the window; the row stays
   * where it is while they are (the layout anchors on the row at the top).
   */
  scrollToIndex(i: number): void {
    if (this.disposed || i < 0 || i >= this.rows.length) return;
    this.pinned = null;
    this.follow = false;
    const total = this.computeOffsets();
    // Room to scroll that far before the window is rebuilt there: the spacers are what gives the list its height.
    this.bottom.style.height = `${total}px`;
    this.setTop(this.offsets[i]!);
    this.layout();
  }

  /** Jumps to the end and follows new output. */
  scrollToBottom(): void {
    this.pinned = null;
    this.follow = true;
    this.layout();
  }

  /**
   * Keeps `el` at its current place on screen while the rows around it
   * change size for a moment (a details element being opened): the list
   * stops following the bottom, so what opens grows downward instead of
   * the view snapping to the end. A scroll by the user ends the pin.
   */
  pin(el: Element, ms = 800): void {
    this.pinned = { el, offset: el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top, until: Date.now() + ms };
    this.follow = false;
  }

  private applyPin(): void {
    const p = this.pinned;
    if (!p) return;
    if (!p.el.isConnected || Date.now() > p.until) { this.pinned = null; return; }
    const d = p.el.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top - p.offset;
    if (Math.abs(d) > 0.5) this.setTop(this.scroller.scrollTop + d);
  }

  /** Something changed size or was added: lay out on the next frame. */
  schedule(): void {
    if (this.disposed || this.frame !== null) return;
    this.frame = requestAnimationFrame(() => { this.frame = null; this.layout(); });
  }

  dispose(): void {
    this.disposed = true;
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.scroller.removeEventListener("scroll", this.onScroll);
    this.scroller.removeEventListener("wheel", this.onWheel);
    this.scroller.removeEventListener("touchstart", this.onTouch);
    this.ro?.disconnect();
  }

  private detach(row: VRow): void {
    const w = this.wrappers.get(row);
    if (!w) return;
    this.ro?.unobserve(w);
    w.remove();
    this.wrappers.delete(row);
  }

  private wrapper(row: VRow): HTMLElement {
    let w = this.wrappers.get(row);
    if (w) return w;
    w = document.createElement("div");
    if (this.rowClass) w.className = this.rowClass;
    if (!row.el) row.el = row.render();
    w.append(row.el);
    this.wrappers.set(row, w);
    this.ro?.observe(w);
    return w;
  }

  private computeOffsets(): number {
    const n = this.rows.length;
    this.offsets.length = n + 1;
    let y = 0;
    for (let i = 0; i < n; i++) { this.offsets[i] = y; y += this.rows[i]!.height ?? this.estimate; }
    this.offsets[n] = y;
    return y;
  }

  /** First index whose bottom edge is past `y`. */
  private indexAt(y: number): number {
    let lo = 0, hi = this.rows.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.offsets[mid + 1]! <= y) lo = mid + 1; else hi = mid; }
    return lo;
  }

  layout(): void {
    if (this.disposed) return;
    try { this.layoutRows(); } finally { this.applyPin(); }
  }

  private layoutRows(): void {
    const s = this.scroller;
    const n = this.rows.length;
    if (!n) { this.win.replaceChildren(); this.top.style.height = this.bottom.style.height = "0px"; return; }
    const view = s.clientHeight || 600;
    // The scroller's real end. The rows' total leaves out what surrounds them in `inner` (its padding), so
    // following to `total - view` stopped short of the end: scrolling the last pixels then set "at the
    // bottom → follow", and following pulled the view back up, on every wheel tick.
    const end = () => Math.max(0, s.scrollHeight - s.clientHeight);
    for (let pass = 0; pass < 4; pass++) {
      const total = this.computeOffsets();
      // Keep the row at the top of the viewport where it is unless following the end.
      const scrollTop = this.follow ? Math.max(0, total - view) : s.scrollTop;
      const anchor = this.indexAt(scrollTop);
      const anchorDelta = this.offsets[anchor]! - scrollTop;
      const first = this.indexAt(Math.max(0, scrollTop - this.overscan));
      const last = Math.min(n - 1, this.indexAt(Math.min(total - 1, scrollTop + view + this.overscan)));
      // The spacers first: a row that holds the focus forces a layout the moment it leaves (the browser clears
      // the focus), and a scroller that is short then pulls scrollTop back to its new end.
      this.top.style.height = `${this.offsets[first]}px`;
      this.bottom.style.height = `${total - this.offsets[last + 1]!}px`;
      // Reconcile the window. Only the rows entering and leaving are touched: taking one out and putting it
      // back would lose its focus, its selection and the scroll position of every code block inside it.
      if (first !== this.first || last !== this.last || this.win.childElementCount !== last - first + 1) {
        const keep = new Set(this.rows.slice(first, last + 1));
        const leaving = [...this.wrappers].filter(([row]) => !keep.has(row));
        let prev: HTMLElement | null = null;
        for (let i = first; i <= last; i++) {
          const w: HTMLElement = this.wrapper(this.rows[i]!);
          if (w.parentNode !== this.win) this.win.insertBefore(w, prev ? prev.nextSibling : this.win.firstChild);
          prev = w;
        }
        for (const [row, w] of leaving) { this.ro?.unobserve(w); w.remove(); this.wrappers.delete(row); }
        this.first = first; this.last = last;
      }
      // Measure what is shown; a change means another pass with the new sizes.
      let changed = false;
      for (let i = first; i <= last; i++) {
        const row = this.rows[i]!;
        const hgt = this.wrappers.get(row)!.offsetHeight;
        if (hgt && hgt !== row.height) { row.height = hgt; changed = true; }
      }
      if (changed) {
        this.computeOffsets();
        this.setTop(this.follow ? end() : Math.max(0, this.offsets[anchor]! - anchorDelta));
        continue;
      }
      if (this.follow && Math.abs(s.scrollTop - end()) > 1) this.setTop(end());
      return;
    }
  }
}
