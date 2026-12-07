/**
 * 96 向全局鼠标视线追踪（支持站姿 idle & 坐姿 sit_work 双态）
 * 脸部盲区随猫猫缩放比例自适应，外圈有效半径由设置滑块实时决定。
 */
export class Gaze96Controller {
  constructor(skinLoader, gazeCanvases) {
    this.skinLoader = skinLoader;
    this.gazeCanvases = gazeCanvases;
    this.activeMode = null;
    this.lastIdx = -1;
  }

  get isActive() {
    return this.activeMode !== null;
  }

  hide(keepVideoHidden = false, curVideo = null) {
    if (!this.activeMode) return;
    this.gazeCanvases.idle.classList.remove('show');
    this.gazeCanvases.sit.classList.remove('show');
    if (!keepVideoHidden && curVideo) {
      curVideo.classList.add('show');
      curVideo.play().catch(() => {});
    }
    this.activeMode = null;
    this.lastIdx = -1;
  }

  update({ enabled, eligible, curKey, curVideo, petH, eyeCssX, eyeCssY, cursorCssX, cursorCssY, maxRadiusPx }) {
    if (!enabled || !eligible || (curKey !== 'idle' && curKey !== 'sit_work')) {
      this.hide(false, curVideo);
      return;
    }

    const mode = curKey === 'sit_work' ? 'sit' : 'idle';
    const sheet = this.skinLoader.gazeSheets[mode];
    const spec = this.skinLoader.manifest?.gaze_96?.[mode];
    if (!sheet || !spec) return;

    const dx = cursorCssX - eyeCssX;
    const dy = cursorCssY - eyeCssY;
    const dist = Math.hypot(dx, dy);

    // Adaptive blind zone prevents jitter near nose across 120~360px smooth scaling
    const baseBlind = spec.blind_radius_px ?? 32;
    const blindR = Math.max(14, baseBlind * (petH / 265));
    const maxR = Math.max(blindR + 30, maxRadiusPx ?? (spec.max_radius_px ?? 480));

    if (dist < blindR || dist > maxR) {
      this.hide(false, curVideo);
      return;
    }

    const stepDeg = spec.step_deg ?? 3.75;
    const hystDeg = Math.min(1.8, spec.hysteresis_deg ?? 1.8);
    const count = spec.count ?? 96;
    const deg = (Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360;

    let idx;
    if (this.lastIdx >= 0 && this.activeMode === mode) {
      const prevDeg = this.lastIdx * stepDeg;
      const diff = Math.abs(((deg - prevDeg + 540) % 360) - 180);
      idx = diff < hystDeg ? this.lastIdx : (Math.round(deg / stepDeg) % count);
    } else {
      idx = Math.round(deg / stepDeg) % count;
    }

    if (idx !== this.lastIdx || this.activeMode !== mode) {
      this.lastIdx = idx;
      const col = idx % spec.cols;
      const row = Math.floor(idx / spec.cols);
      const canvas = this.gazeCanvases[mode];
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, spec.cell_w, spec.cell_h);
      ctx.drawImage(
        sheet,
        col * spec.cell_w, row * spec.cell_h, spec.cell_w, spec.cell_h,
        0, 0, spec.cell_w, spec.cell_h
      );
    }

    if (this.activeMode !== mode) {
      this.gazeCanvases.idle.classList.toggle('show', mode === 'idle');
      this.gazeCanvases.sit.classList.toggle('show', mode === 'sit');
      if (curVideo) {
        curVideo.classList.remove('show');
        curVideo.pause();
      }
      this.activeMode = mode;
    }
  }
}
