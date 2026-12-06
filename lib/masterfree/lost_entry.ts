// Link state of a sync node to each entry, and the grace timer that declares an entry lost
// (session-lifecycle-events D4/D5).
//
// - linkOpened: the socket to the entry is up (listenEntry ran). The timer keeps running until
//   the session snapshot succeeds, since only then does sync know the entry's sessions again.
// - linkConfirmed: the snapshot succeeded. Cancels the timer and clears the lost flag. Only a
//   confirmed link counts as seeing the entry (refusesSynthetic): an open link whose snapshot
//   has not succeeded yet, or failed, does not.
// - linkClosed: the socket closed. Starts the grace timer, unless detection is off (graceMs 0),
//   a timer already runs, or the entry is already lost.
// - on expiry the entry is lost and onExpire runs. rearm() starts another grace period while
//   the entry stays lost, so the owner can retry.

export type DetectorTimers = {
  set: (callback: () => void, ms: number) => any
  clear: (handle: any) => void
}

const realTimers: DetectorTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle),
}

type LinkState = {
  open: boolean
  confirmed: boolean
  timer: any
  lost: boolean
}

export class LostEntryDetector {
  private links: Map<string, LinkState> = new Map()

  constructor (
    private graceMs: number,
    private onExpire: (entryId: string) => void,
    private timers: DetectorTimers = realTimers
  ) {}

  isEnabled (): boolean {
    return this.graceMs > 0
  }

  linkOpened (entryId: string): void {
    const link = this.getLink(entryId)
    link.open = true
    link.confirmed = false
  }

  linkConfirmed (entryId: string): void {
    const link = this.getLink(entryId)
    link.open = true
    link.confirmed = true
    link.lost = false
    this.stopTimer(link)
  }

  linkClosed (entryId: string): void {
    const link = this.getLink(entryId)
    link.open = false
    link.confirmed = false
    if (!link.lost) {
      this.startTimer(entryId, link)
    }
  }

  // Another grace period for an entry that is still lost and not reconnected.
  rearm (entryId: string): void {
    const link = this.getLink(entryId)
    if (link.lost && !link.open) {
      this.startTimer(entryId, link)
    }
  }

  isLost (entryId: string): boolean {
    return this.links.get(entryId)?.lost ?? false
  }

  isTimerRunning (entryId: string): boolean {
    return this.links.get(entryId)?.timer !== undefined && this.links.get(entryId)?.timer !== null
  }

  // D5: this node still sees the entry, so it must not help close the entry's sessions.
  refusesSynthetic (entryId: string): boolean {
    const link = this.links.get(entryId)
    if (!link) {
      return false
    }
    return link.open && link.confirmed && !link.lost
  }

  stopAll (): void {
    for (const link of this.links.values()) {
      this.stopTimer(link)
    }
  }

  private getLink (entryId: string): LinkState {
    let link = this.links.get(entryId)
    if (!link) {
      link = { open: false, confirmed: false, timer: null, lost: false }
      this.links.set(entryId, link)
    }
    return link
  }

  private startTimer (entryId: string, link: LinkState): void {
    if (this.graceMs <= 0 || (link.timer !== null && link.timer !== undefined)) {
      return
    }
    link.timer = this.timers.set(() => {
      link.timer = null
      if (link.open && !link.lost) {
        return // reconnected but not yet confirmed: keep waiting for the snapshot
      }
      link.lost = true
      this.onExpire(entryId)
    }, this.graceMs)
  }

  private stopTimer (link: LinkState): void {
    if (link.timer !== null && link.timer !== undefined) {
      this.timers.clear(link.timer)
      link.timer = null
    }
  }
}
