/**
 * Feed scrolling for the activity panel (architecture.md rev 2 section 10.2).
 *
 * A tiny pure controller keeps the panel's scroll rules testable without a
 * terminal: follow the newest line by default, stop following as soon as the
 * user scrolls up, and resume following when they reach the bottom again.
 */

const MIN_VIEWPORT = 1;

export class ScrollController {
  private viewport = 20;
  private total = 0;
  private offset = 0;
  private following = true;

  setViewport(rows: number): void {
    this.viewport = Math.max(MIN_VIEWPORT, Math.floor(rows));
    this.clamp();
  }

  /** Called whenever the rendered line count changes. */
  setTotal(rows: number): void {
    this.total = Math.max(0, Math.floor(rows));
    if (this.following) {
      this.offset = this.maxOffset();
      return;
    }
    this.clamp();
  }

  /** First visible row. */
  position(): number {
    return this.offset;
  }

  isFollowing(): boolean {
    return this.following;
  }

  up(rows = 1): void {
    this.moveTo(this.offset - rows);
  }

  down(rows = 1): void {
    this.moveTo(this.offset + rows);
  }

  pageUp(): void {
    this.moveTo(this.offset - Math.max(1, this.viewport - 1));
  }

  pageDown(): void {
    this.moveTo(this.offset + Math.max(1, this.viewport - 1));
  }

  home(): void {
    this.moveTo(0);
  }

  end(): void {
    this.moveTo(this.maxOffset());
  }

  private moveTo(next: number): void {
    this.offset = Math.min(Math.max(0, Math.floor(next)), this.maxOffset());
    this.following = this.offset >= this.maxOffset();
  }

  private clamp(): void {
    this.offset = Math.min(this.offset, this.maxOffset());
    if (this.following) this.offset = this.maxOffset();
  }

  private maxOffset(): number {
    return Math.max(0, this.total - this.viewport);
  }
}
