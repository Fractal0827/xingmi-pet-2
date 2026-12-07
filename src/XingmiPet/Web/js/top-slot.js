/**
 * 头顶纯透明单槽位动态岛（按最高优先级严格互斥，绝不叠罗汉）：
 * 1. 对话气泡（最高优临时层，2.5s 自动归还，按方案 A 临时替掉计时器与迷你条）
 * 2. 双击大看板打开期间：隐藏迷你条避免重复
 * 3. 鼠标在甜甜圈环带内（外圈靠近、内圈可点击猫身自动隐身不挡交互）：纯透明 5h/周迷你双条
 * 4. 工作态底盘：纯透明极简计时器；空闲态头顶全空
 */
export class TopSlotController {
  constructor(els) {
    this.slotRoot = els.topSlot;
    this.bubbleEl = els.slotBubble;
    this.miniEl = els.slotMiniBar;
    this.timerEl = els.slotTimer;
    this.bar5h = els.miniBar5h;
    this.val5h = els.miniVal5h;
    this.barWk = els.miniBarWk;
    this.valWk = els.miniValWk;
    this.timerText = els.timerText;

    this.miniBarMode = 'ring'; // 'ring' | 'always' | 'off'
    this.dashboardOpen = false;
    this.working = false;
    this.workStartMs = 0;
    this.timerTick = null;

    this.bubbleActive = false;
    this.bubbleTimer = null;

    this.inRingNow = false;
    this.miniVisibleByRing = false;
    this.ringEnterTimer = null;
    this.ringLeaveTimer = null;
  }

  setAnchorTop(topCssPx) {
    this.slotRoot.style.top = topCssPx.toFixed(1) + 'px';
  }

  setMiniBarMode(mode) {
    this.miniBarMode = mode || 'ring';
    this.render();
  }

  setDashboardOpen(open) {
    this.dashboardOpen = !!open;
    this.render();
  }

  setQuota(pct5h, pctWk) {
    const apply = (val, barEl, txtEl) => {
      if (typeof val === 'number' && Number.isFinite(val)) {
        const clamped = Math.max(0, Math.min(100, val));
        barEl.style.width = clamped.toFixed(0) + '%';
        barEl.classList.toggle('warn', clamped < 30 && clamped >= 15);
        barEl.classList.toggle('crit', clamped < 15);
        txtEl.textContent = clamped.toFixed(0) + '%';
      } else {
        barEl.style.width = '0%';
        barEl.classList.remove('warn', 'crit');
        txtEl.textContent = '--%';
      }
    };
    apply(pct5h, this.bar5h, this.val5h);
    apply(pctWk, this.barWk, this.valWk);
  }

  setWorking(active, startEpochMs = null) {
    if (active && startEpochMs && startEpochMs > 0) {
      this.workStartMs = startEpochMs;
      this.updateTimerText();
    }
    if (this.working === active) return;
    this.working = active;
    if (active) {
      if (!startEpochMs || startEpochMs <= 0) {
        this.workStartMs = Date.now();
      }
      this.updateTimerText();
      if (!this.timerTick) {
        this.timerTick = setInterval(() => this.updateTimerText(), 1000);
      }
    } else {
      if (this.timerTick) {
        clearInterval(this.timerTick);
        this.timerTick = null;
      }
    }
    this.render();
  }

  updateTimerText() {
    const sec = Math.max(0, Math.floor((Date.now() - this.workStartMs) / 1000));
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = String(sec % 60).padStart(2, '0');
    this.timerText.textContent = `${mm}:${ss}`;
  }

  say(text, sec = 2.6) {
    if (!text) return;
    this.bubbleEl.textContent = text;
    this.bubbleActive = true;
    this.render();

    if (this.bubbleTimer) clearTimeout(this.bubbleTimer);
    this.bubbleTimer = setTimeout(() => {
      this.bubbleActive = false;
      this.bubbleTimer = null;
      this.render();
    }, sec * 1000);
  }

  /**
   * 甜甜圈环带探测：
   * - 进入猫猫本体可点击内圈 (overHit || dist < innerR) -> 立刻温柔淡出，绝不遮挡摸头/双击/抓起
   * - 停留在环带区 (innerR <= dist <= outerR && !overHit) -> 轻延迟 140ms 淡入，避免快速划过乱闪
   * - 离开外圈 -> 延迟 1500ms 后淡出，切回空白或纯透明工作计时器
   */
  updatePointerProximity({ distFromCenter, innerProtectR, outerRingR, overHit, dragging }) {
    if (this.miniBarMode !== 'ring' || dragging) {
      this.clearRingTimers();
      if (this.miniVisibleByRing) {
        this.miniVisibleByRing = false;
        this.render();
      }
      return;
    }

    // Entered inner clickable zone -> immediately fade out so interaction is 100% unobstructed
    if (overHit || distFromCenter < innerProtectR) {
      this.inRingNow = false;
      this.clearRingTimers();
      if (this.miniVisibleByRing) {
        this.miniVisibleByRing = false;
        this.render();
      }
      return;
    }

    const insideRing = distFromCenter >= innerProtectR && distFromCenter <= outerRingR;
    if (insideRing) {
      if (this.ringLeaveTimer) {
        clearTimeout(this.ringLeaveTimer);
        this.ringLeaveTimer = null;
      }
      if (!this.miniVisibleByRing && !this.ringEnterTimer) {
        this.ringEnterTimer = setTimeout(() => {
          this.ringEnterTimer = null;
          this.miniVisibleByRing = true;
          this.render();
        }, 140);
      }
    } else {
      if (this.ringEnterTimer) {
        clearTimeout(this.ringEnterTimer);
        this.ringEnterTimer = null;
      }
      if (this.miniVisibleByRing && !this.ringLeaveTimer) {
        this.ringLeaveTimer = setTimeout(() => {
          this.ringLeaveTimer = null;
          this.miniVisibleByRing = false;
          this.render();
        }, 1500);
      }
    }
    this.inRingNow = insideRing;
  }

  clearRingTimers() {
    if (this.ringEnterTimer) { clearTimeout(this.ringEnterTimer); this.ringEnterTimer = null; }
    if (this.ringLeaveTimer) { clearTimeout(this.ringLeaveTimer); this.ringLeaveTimer = null; }
  }

  render() {
    let active = 'none';
    if (this.bubbleActive) {
      active = 'bubble';
    } else if (!this.dashboardOpen && (this.miniBarMode === 'always' || (this.miniBarMode === 'ring' && this.miniVisibleByRing))) {
      active = 'minibar';
    } else if (this.working) {
      active = 'timer';
    }

    this.bubbleEl.classList.toggle('show', active === 'bubble');
    this.miniEl.classList.toggle('show', active === 'minibar');
    this.timerEl.classList.toggle('show', active === 'timer');
  }
}
