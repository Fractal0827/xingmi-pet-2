/**
 * 零闪白、极低内存 2-Slot 双缓冲 VP9 Alpha 视频切换引擎：
 * - 稳态仅维持 1 条活跃解码管线；切换瞬间在备用槽位预解首帧并通过 requestVideoFrameCallback 原子翻转；
 * - 翻转 35ms 后立即释放旧槽位 src，彻底杜绝 27 条视频常驻造成的 ~200MB GPU/渲染内存占用。
 */
export class ClipPlayer {
  constructor(skinLoader, hooks = {}) {
    this.skinLoader = skinLoader;
    this.hooks = hooks;
    this.curKey = '';
    this.activeSlotIdx = 0;
    this.clipSeq = 0;
    this.pausedForHidden = false;
    this.releaseTimer = null;
  }

  get currentVideo() {
    return this.skinLoader.slots[this.activeSlotIdx] || null;
  }

  showClip(key, { loop = false, rate = 1.0, onEnded = null } = {}) {
    const url = this.skinLoader.clipUrls[key];
    const slots = this.skinLoader.slots;
    if (!url || slots.length < 2) return;

    const mySeq = ++this.clipSeq;
    const prevKey = this.curKey;
    this.curKey = key;

    if (this.releaseTimer) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }

    const activeVid = slots[this.activeSlotIdx];
    const standbyIdx = 1 - this.activeSlotIdx;
    const standbyVid = slots[standbyIdx];

    activeVid.onended = null;
    standbyVid.onended = null;

    // Fast-path: same clip already loaded & visible on active slot
    if (prevKey === key && activeVid.dataset.clipKey === key && activeVid.classList.contains('show')) {
      activeVid.loop = !!loop;
      activeVid.defaultPlaybackRate = rate;
      activeVid.playbackRate = rate;
      if (this.hooks.isGazeActive?.()) {
        this.hooks.hideGaze?.(true);
      }
      try { activeVid.currentTime = 0; } catch {}
      if (onEnded) activeVid.onended = () => { if (mySeq === this.clipSeq) onEnded(); };
      if (!this.pausedForHidden) activeVid.play().catch(() => {});
      this.hooks.onAfterSwap?.(key);
      return;
    }

    // Prepare standby slot with target clip geometry & URL
    const target = standbyVid;
    const prev = activeVid;

    target.classList.remove('show');
    target.classList.add('staging');
    target.dataset.clipKey = key;
    target.loop = !!loop;
    // IMPORTANT: HTML5 video.load() resets playbackRate to defaultPlaybackRate (1.0)!
    // Lock defaultPlaybackRate BEFORE load() and re-apply playbackRate AFTER load() & inside commitSwap().
    target.defaultPlaybackRate = rate;
    target.playbackRate = rate;
    this.skinLoader.applySlotGeometry(target, key);

    let swapped = false;
    const commitSwap = () => {
      if (mySeq !== this.clipSeq || swapped) return;
      swapped = true;

      target.defaultPlaybackRate = rate;
      target.playbackRate = rate;
      target.classList.remove('staging');
      target.classList.add('show');
      this.activeSlotIdx = standbyIdx;
      this.hooks.hideGaze?.(true);

      prev.classList.remove('show', 'staging');
      prev.pause();

      if (onEnded) {
        target.onended = () => {
          if (mySeq === this.clipSeq) onEnded();
        };
      }
      this.hooks.onAfterSwap?.(key);

      // Release previous slot decoder & GPU texture pool right after swap settles
      this.releaseTimer = setTimeout(() => {
        this.releaseTimer = null;
        if (prev !== this.currentVideo && !prev.classList.contains('staging')) {
          try {
            prev.onended = null;
            prev.pause();
            prev.removeAttribute('src');
            prev.load();
            prev.dataset.clipKey = '';
          } catch {}
        }
      }, 45);
    };

    if (target.src !== url) {
      target.src = url;
      try { target.load(); } catch {}
    } else if (target.readyState >= 1) {
      try { target.currentTime = 0; } catch {}
    }

    target.defaultPlaybackRate = rate;
    target.playbackRate = rate;

    if (this.pausedForHidden) {
      commitSwap();
      return;
    }

    target.play().catch(() => {});

    if (typeof target.requestVideoFrameCallback === 'function') {
      target.requestVideoFrameCallback(() => commitSwap());
    } else {
      target.addEventListener('loadeddata', () => requestAnimationFrame(commitSwap), { once: true });
    }
    // Safety fallback so swap never stalls even on slow decode
    setTimeout(commitSwap, 260);
  }

  setHiddenPaused(paused) {
    if (this.pausedForHidden === paused) return;
    this.pausedForHidden = paused;
    const cur = this.currentVideo;
    if (!cur) return;
    if (paused) {
      cur.pause();
    } else if (!this.hooks.isGazeActive?.()) {
      cur.play().catch(() => {});
    }
  }
}
