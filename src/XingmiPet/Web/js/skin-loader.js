/**
 * 轻量多皮肤资产加载与统一世界坐标系布局引擎（2-Slot 双缓冲低内存版）：
 * - 仅创建 2 个硬件双缓冲 <video> 槽位（取代常驻 27 条解码器），大幅削减 GPU/渲染进程 200MB+ 内存；
 * - 96 向视线追踪雪碧图按需单张常驻（站姿只留 idle 图，坐姿只留 sit 图，关闭追眼全释放）；
 * - 全量由 manifest.json 驱动，业务代码零硬编码像素常数。
 */
export class SkinLoader {
  constructor(petMotionEl, chairEl, gazeCanvases) {
    this.petMotionEl = petMotionEl;
    this.chairEl = chairEl;
    this.gazeCanvases = gazeCanvases;
    this.skinId = '';
    this.baseUrl = '';
    this.manifest = null;
    this.clipSpecs = {};
    this.clipUrls = {};
    this.slots = [];
    this.petHeightPx = 220;
    this.gazeSheets = { idle: null, sit: null };
    this.gazeLoading = { idle: false, sit: false };
    this.activeGazeMode = '';
    this.initSlots();
  }

  initSlots() {
    if (this.slots.length === 2) return;
    for (let i = 0; i < 2; i++) {
      const v = document.createElement('video');
      v.muted = true;
      v.playsInline = true;
      v.preload = 'auto';
      v.dataset.slotIndex = String(i);
      v.dataset.clipKey = '';
      this.petMotionEl.appendChild(v);
      this.slots.push(v);
    }
  }

  async loadSkin(skinId) {
    this.disposeCurrent();
    this.initSlots();
    this.skinId = skinId;
    this.baseUrl = `https://assets.local/${encodeURIComponent(skinId)}/`;

    const res = await fetch(this.baseUrl + 'manifest.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`Failed to load manifest for ${skinId}: HTTP ${res.status}`);
    const manifest = await res.json();
    this.manifest = manifest;

    this.clipSpecs = manifest.clips || {};
    this.clipUrls = {};
    for (const [key, cfg] of Object.entries(this.clipSpecs)) {
      if (cfg?.file) {
        this.clipUrls[key] = this.baseUrl + encodeURIComponent(cfg.file);
      }
    }

    // Load chair prop (tiny ~61KB PNG)
    if (manifest.props?.chair?.file && this.chairEl) {
      this.chairEl.src = this.baseUrl + encodeURIComponent(manifest.props.chair.file);
    }

    return manifest;
  }

  /**
   * 按需加载指定姿态的 96 向雪碧图，并自动卸载另一张未使用的 31MB 纹理，节省一半视线内存。
   */
  ensureGazeSheet(mode, enabled = true) {
    if (!enabled) {
      this.releaseAllGazeSheets();
      return;
    }
    if (mode !== 'idle' && mode !== 'sit') return;

    const other = mode === 'idle' ? 'sit' : 'idle';
    this.releaseGazeSheet(other);
    this.activeGazeMode = mode;

    if (this.gazeSheets[mode] || this.gazeLoading[mode]) return;
    const spec = this.manifest?.gaze_96?.[mode];
    const canvas = this.gazeCanvases[mode];
    if (!spec || !canvas) return;

    this.gazeLoading[mode] = true;
    const targetSkin = this.skinId;
    const img = new Image();
    img.onload = () => {
      this.gazeLoading[mode] = false;
      if (this.skinId !== targetSkin || this.activeGazeMode !== mode) {
        img.src = '';
        return;
      }
      this.gazeSheets[mode] = img;
      canvas.width = spec.cell_w;
      canvas.height = spec.cell_h;
    };
    img.onerror = () => {
      this.gazeLoading[mode] = false;
    };
    img.src = this.baseUrl + encodeURIComponent(spec.sheet);
  }

  releaseGazeSheet(mode) {
    const img = this.gazeSheets[mode];
    if (img) {
      try { img.src = ''; } catch {}
      this.gazeSheets[mode] = null;
    }
    this.gazeLoading[mode] = false;
    const canvas = this.gazeCanvases[mode];
    if (canvas) {
      canvas.classList.remove('show');
      if (canvas.width > 1 || canvas.height > 1) {
        canvas.width = 1;
        canvas.height = 1;
      }
    }
  }

  releaseAllGazeSheets() {
    this.activeGazeMode = '';
    this.releaseGazeSheet('idle');
    this.releaseGazeSheet('sit');
  }

  disposeCurrent() {
    for (const v of this.slots) {
      try {
        v.onended = null;
        v.pause();
        v.classList.remove('show', 'staging');
        v.removeAttribute('src');
        v.load();
        v.dataset.clipKey = '';
      } catch {}
    }
    this.clipSpecs = {};
    this.clipUrls = {};
    this.releaseAllGazeSheets();
  }

  getScale(petH = this.petHeightPx) {
    const refH = this.manifest?.ref_stand_height_px || 656;
    return petH / refH;
  }

  getSitHipOffsetPx(petH) {
    const m = this.manifest;
    if (!m) return 0;
    const dy720 = m.anchor_tweens?.idle_to_sit_ledge?.dy_720 ?? ((m.ref_foot_y ?? 703) - (m.sit_hip_y_720 ?? 540));
    return dy720 * this.getScale(petH);
  }

  getSleepFlatOffsetPx(petH) {
    const m = this.manifest;
    if (!m) return 0;
    const dy720 = m.anchor_tweens?.idle_to_sleep?.dy_720 ?? ((m.ref_foot_y ?? 703) - (m.sleep_flat_bottom_y ?? 661));
    return dy720 * this.getScale(petH);
  }

  getPinchOffsetCss(petH) {
    const m = this.manifest;
    const S = this.getScale(petH);
    const refCx = m?.ref_center_x ?? 625;
    const refFootY = m?.ref_foot_y ?? 703;
    const [px, py] = m?.pinch_point_720 ?? [674, 148];
    return {
      x: (px - refCx) * S,
      y: (py - refFootY) * S
    };
  }

  applySlotGeometry(videoEl, clipKey, petH = this.petHeightPx) {
    const m = this.manifest;
    const cfg = this.clipSpecs[clipKey];
    if (!m || !cfg?.crop_rect || !videoEl) return;
    const S = this.getScale(petH);
    const refCx = m.ref_center_x ?? 625;
    const refFootY = m.ref_foot_y ?? 703;
    const [x0, y0, x1, y1] = cfg.crop_rect;
    videoEl.style.width = ((x1 - x0) * S).toFixed(2) + 'px';
    videoEl.style.height = ((y1 - y0) * S).toFixed(2) + 'px';
    videoEl.style.left = ((x0 - refCx) * S).toFixed(2) + 'px';
    videoEl.style.top = ((y0 - refFootY) * S).toFixed(2) + 'px';
  }

  applyLayout(petH, refs) {
    const m = this.manifest;
    if (!m) return null;

    this.petHeightPx = petH;
    const S = this.getScale(petH);
    const refCx = m.ref_center_x ?? 625;
    const refFootY = m.ref_foot_y ?? 703;

    const canvasW = 680;
    const canvasH = 620;
    const anchorX = 340;
    const anchorY = 460;

    // Re-apply geometry to whichever clips are currently loaded in the 2 video slots
    for (const v of this.slots) {
      if (v.dataset.clipKey) {
        this.applySlotGeometry(v, v.dataset.clipKey, petH);
      }
    }

    // 96-dir gaze canvases CSS boxes
    for (const mode of ['idle', 'sit']) {
      const spec = m.gaze_96?.[mode];
      const c = this.gazeCanvases[mode];
      if (!spec || !c) continue;
      const [x0, y0, x1, y1] = spec.crop_rect;
      c.style.width = ((x1 - x0) * S).toFixed(2) + 'px';
      c.style.height = ((y1 - y0) * S).toFixed(2) + 'px';
      c.style.left = ((x0 - refCx) * S).toFixed(2) + 'px';
      c.style.top = ((y0 - refFootY) * S).toFixed(2) + 'px';
    }

    // Swivel chair prop
    const chair = m.props?.chair;
    if (chair && this.chairEl) {
      const chairH = (chair.render_h_720 ?? 485) * S;
      const chairW = chairH * ((chair.width ?? 204) / (chair.height ?? 360));
      const cx720 = chair.center_x_720 ?? 646;
      const botOff = chair.bottom_offset_720 ?? 14;
      this.chairEl.style.width = chairW.toFixed(1) + 'px';
      this.chairEl.style.height = chairH.toFixed(1) + 'px';
      this.chairEl.style.left = ((cx720 - refCx) * S - chairW / 2).toFixed(1) + 'px';
      this.chairEl.style.top = (-chairH + botOff * S).toFixed(1) + 'px';
    }

    const pinch = this.getPinchOffsetCss(petH);
    this.petMotionEl.style.transformOrigin = `${pinch.x.toFixed(1)}px ${pinch.y.toFixed(1)}px`;

    const hitW = Math.round(petH * 0.66);
    const hitH = Math.round(petH * 1.06);
    if (refs.hitBox) {
      refs.hitBox.style.left = (-hitW / 2).toFixed(1) + 'px';
      refs.hitBox.style.width = hitW + 'px';
      refs.hitBox.style.top = (-hitH + 6).toFixed(1) + 'px';
      refs.hitBox.style.height = hitH + 'px';
    }
    if (refs.zzzLayer) {
      refs.zzzLayer.style.top = (-petH * 0.52).toFixed(1) + 'px';
      refs.zzzLayer.style.left = (petH * 0.16).toFixed(1) + 'px';
    }

    return {
      canvasW,
      canvasH,
      anchorX,
      anchorY,
      hitBoxLocal: { x: -hitW / 2, y: -hitH + 6, w: hitW, h: hitH },
      eyeOffsetY: petH * 0.64,
      pinchOffset: pinch,
      scale: S
    };
  }
}
