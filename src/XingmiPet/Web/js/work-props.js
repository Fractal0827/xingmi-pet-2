/**
 * 工作态工具联动星光矢量小道具（仅在 sit_work 播放期间在猫猫身侧浮现）：
 * - terminal / code / read / search / subagent / think 6 档动态 SVG；
 * - 内置 1.8s 最小驻留防抖，工具高频连续切换时绝不乱闪。
 */
const PROP_SVGS = {
  terminal: {
    label: 'CLI',
    svg: `<svg viewBox="0 0 44 34" fill="none">
      <rect x="2" y="3" width="40" height="28" rx="6" fill="rgba(16,22,40,0.88)" stroke="#67d8ff" stroke-width="1.6"/>
      <circle cx="8" cy="8.5" r="1.4" fill="#fb7185"/>
      <circle cx="13" cy="8.5" r="1.4" fill="#fbbf24"/>
      <circle cx="18" cy="8.5" r="1.4" fill="#43d9ad"/>
      <path d="M9 17 L14.5 21 L9 25" stroke="#7ee8fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <rect class="wp-blink" x="18" y="23.5" width="9" height="2.2" rx="1" fill="#a78bfa"/>
    </svg>`
  },
  code: {
    label: 'CODE',
    svg: `<svg viewBox="0 0 44 34" fill="none">
      <rect x="2" y="3" width="40" height="28" rx="6" fill="rgba(18,22,42,0.88)" stroke="#a78bfa" stroke-width="1.6"/>
      <path d="M15 12 L9.5 17.5 L15 23" stroke="#7ee8fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M29 12 L34.5 17.5 L29 23" stroke="#7ee8fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      <path class="wp-pulse" d="M24 10.5 L20 24.5" stroke="#c4b5fd" stroke-width="2" stroke-linecap="round"/>
    </svg>`
  },
  read: {
    label: 'READ',
    svg: `<svg viewBox="0 0 44 34" fill="none">
      <rect x="5" y="3" width="34" height="28" rx="6" fill="rgba(18,24,44,0.88)" stroke="#6fa8ff" stroke-width="1.6"/>
      <line x1="11" y1="11" x2="29" y2="11" stroke="#9ec5ff" stroke-width="2" stroke-linecap="round"/>
      <line x1="11" y1="17" x2="33" y2="17" stroke="#67d8ff" stroke-width="2" stroke-linecap="round"/>
      <line x1="11" y1="23" x2="25" y2="23" stroke="#a78bfa" stroke-width="2" stroke-linecap="round"/>
      <rect class="wp-scan" x="9" y="8" width="26" height="3" rx="1.5" fill="rgba(126,232,250,0.45)"/>
    </svg>`
  },
  search: {
    label: 'FIND',
    svg: `<svg viewBox="0 0 44 34" fill="none">
      <rect x="3" y="3" width="38" height="28" rx="6" fill="rgba(16,24,42,0.88)" stroke="#43d9ad" stroke-width="1.6"/>
      <circle class="wp-pulse" cx="20" cy="16" r="6.5" stroke="#7ee8fa" stroke-width="2"/>
      <line x1="25" y1="21" x2="31" y2="26.5" stroke="#5ef2be" stroke-width="2.4" stroke-linecap="round"/>
    </svg>`
  },
  subagent: {
    label: 'TEAM',
    svg: `<svg viewBox="0 0 44 34" fill="none">
      <rect x="3" y="3" width="38" height="28" rx="6" fill="rgba(22,20,46,0.88)" stroke="#c084fc" stroke-width="1.6"/>
      <path class="wp-spin" d="M22 8 L24.2 14.8 L31 17 L24.2 19.2 L22 26 L19.8 19.2 L13 17 L19.8 14.8 Z" fill="#7ee8fa"/>
      <circle cx="11" cy="11" r="2" fill="#c084fc"/>
      <circle cx="33" cy="23" r="2" fill="#67d8ff"/>
    </svg>`
  },
  think: {
    label: 'AI',
    svg: `<svg viewBox="0 0 44 34" fill="none">
      <rect x="3" y="3" width="38" height="28" rx="6" fill="rgba(18,22,42,0.85)" stroke="#818cf8" stroke-width="1.5"/>
      <circle class="wp-dot d1" cx="14" cy="17" r="2.6" fill="#7ee8fa"/>
      <circle class="wp-dot d2" cx="22" cy="17" r="2.6" fill="#9ec5ff"/>
      <circle class="wp-dot d3" cx="30" cy="17" r="2.6" fill="#c084fc"/>
    </svg>`
  }
};

export class WorkPropsController {
  constructor(layerEl) {
    this.el = layerEl;
    this.visible = false;
    this.currentProp = 'think';
    this.pendingProp = null;
    this.lastSwapMs = 0;
    this.debounceTimer = null;
    this.renderSvg('think');
  }

  setLayout(petHeightPx, side = 'left') {
    const scale = Math.max(0.68, Math.min(1.25, petHeightPx / 220));
    const dx = Math.round(petHeightPx * 0.44) * (side === 'left' ? -1 : 1);
    const dy = -Math.round(petHeightPx * 0.64);
    this.el.style.left = `${dx}px`;
    this.el.style.top = `${dy}px`;
    this.el.style.setProperty('--wp-scale', scale.toFixed(3));
  }

  setTool(propKind) {
    const next = PROP_SVGS[propKind] ? propKind : 'think';
    if (next === this.currentProp) {
      this.pendingProp = null;
      return;
    }

    const now = performance.now();
    const minHoldMs = 1800;
    const elapsed = now - this.lastSwapMs;

    if (elapsed >= minHoldMs || !this.visible) {
      this.applySwap(next);
    } else {
      this.pendingProp = next;
      if (!this.debounceTimer) {
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = null;
          if (this.pendingProp && this.pendingProp !== this.currentProp) {
            this.applySwap(this.pendingProp);
          }
          this.pendingProp = null;
        }, minHoldMs - elapsed);
      }
    }
  }

  applySwap(propKind) {
    this.currentProp = propKind;
    this.lastSwapMs = performance.now();
    this.renderSvg(propKind);
  }

  renderSvg(propKind) {
    const def = PROP_SVGS[propKind] || PROP_SVGS.think;
    this.el.innerHTML = `<div class="wp-float">${def.svg}</div>`;
  }

  setVisible(show) {
    const next = Boolean(show);
    if (this.visible === next) return;
    this.visible = next;
    this.el.classList.toggle('show', next);
    if (next) this.lastSwapMs = performance.now();
  }
}
