import { SkinLoader } from './skin-loader.js';
import { ClipPlayer } from './clip-player.js';
import { Gaze96Controller } from './gaze-96.js';
import { TopSlotController } from './top-slot.js';
import { WorkPropsController } from './work-props.js';

const host = window.chrome?.webview;
function postHost(obj) {
  try { host?.postMessage(obj); } catch {}
}

window.addEventListener('error', (e) => {
  postHost({ type: 'log', msg: `JS ERROR: ${e.message} @ ${e.filename}:${e.lineno}` });
});
window.addEventListener('unhandledrejection', (e) => {
  postHost({ type: 'log', msg: `PROMISE ERROR: ${e.reason}` });
});

// DOM refs
const stageEl = document.getElementById('stage');
const occMaskEl = document.getElementById('occlusionMask');
const occMaskBg = document.getElementById('occMaskBg');
const occMaskHole = document.getElementById('occMaskHole');
const fxLayer = document.getElementById('fxLayer');
const petRoot = document.getElementById('petRoot');
const petOffset = document.getElementById('petOffset');
const petBounce = document.getElementById('petBounce');
const petMotion = document.getElementById('petMotion');
const topSlotEl = document.getElementById('topSlot');
const chairProp = document.getElementById('chairProp');
const hitBox = document.getElementById('hitBox');
const zzzLayer = document.getElementById('zzzLayer');
const workPropLayer = document.getElementById('workPropLayer');
const gazeCanvases = {
  idle: document.getElementById('gazeIdleCanvas'),
  sit: document.getElementById('gazeSitCanvas')
};

const skinLoader = new SkinLoader(petMotion, chairProp, gazeCanvases);
const gaze = new Gaze96Controller(skinLoader, gazeCanvases);
const workProps = new WorkPropsController(workPropLayer);
const topSlot = new TopSlotController({
  topSlot: topSlotEl,
  slotBubble: document.getElementById('slotBubble'),
  slotMiniBar: document.getElementById('slotMiniBar'),
  slotTimer: document.getElementById('slotTimer'),
  miniBar5h: document.getElementById('miniBar5h'),
  miniVal5h: document.getElementById('miniVal5h'),
  miniBarWk: document.getElementById('miniBarWk'),
  miniValWk: document.getElementById('miniValWk'),
  timerText: document.getElementById('timerText')
});

const player = new ClipPlayer(skinLoader, {
  isGazeActive: () => gaze.isActive,
  hideGaze: (keepHidden) => gaze.hide(keepHidden, player.currentVideo),
  onAfterSwap: (key) => {
    zzzLayer.classList.toggle('show', key === 'sleep_loop');
    workProps.setVisible(key === 'sit_work' && !hiddenForFullscreen);
    updateMotionTransform();
    refreshGaze();
  }
});

// Runtime config & world metrics
let config = {
  skinId: 'skin2_兜帽星米',
  petHeightPx: 220,
  gazeEnabled: true,
  gazeRadiusPx: 460,
  patrolEnabled: false,
  patrolLeftLimitPx: 520,
  dropMode: 'gravity',
  fullscreenHideEnabled: true,
  autoSleepMinutes: 5,
  miniBarMode: 'ring',
  transitionSpeed: 1.5,
  peekOnStartup: true
};

let dpiScale = 1.0;
let workArea = { left: 0, top: 0, right: 1920, bottom: 1040, width: 1920, height: 1040 };
let monitorBounds = { left: 0, top: 0, right: 1920, bottom: 1080, width: 1920, height: 1080 };
let petPhysX = 1750;
let petPhysY = 1040;
let layout = null;

// Phase 2: Anchored desktop window state ({ hwnd, winLeft, winRight, winTop } or null)
let anchoredWin = null;
let occlusionPhysRect = null;   // Active Antigravity popover rect in physical screen px
let occlusionRenderRect = null; // Last active rect retained during 85ms fade-out
let occAlpha = 0;               // 0 = unmasked, 1 = fully occluded inside popover rect
let occTargetAlpha = 0;
let occFadeRaf = null;
let occLastTickMs = 0;
let occMaskApplied = false;
let occMaskW = 680;
let occMaskH = 620;
let hiddenForFullscreen = false;
let lastActiveMs = Date.now();

// Phase 3: Antigravity live telemetry state
let telemetryWorking = false;
let telemetryWorkStartMs = 0;
let startupFinished = false;
let isExitingMagic = false;
let exitSparkleTimer = null;

// Posture & animation states
let posture = 'stand';        // 'stand' | 'sit_ledge' | 'sit_chair' | 'sleep' | 'approval'
let standingUpClip = null;    // 'sleep_to_idle' | 'sit_to_idle' | 'approval_exit' | null
let pendingStandCallback = null;
let visualOffsetY = 0;
let mirror = false;
let swingAngle = 0;
let swingVel = 0;
let dragMouseVx = 0;
let isDragging = false;
let dragSeq = 0;
let dragStartedAtMs = 0;
let lastDragMoveAtMs = 0;
let dragPhase = 'none';
let resumeIntent = 'idle';    // 'idle' | 'work' | 'approval'

let lastCursorCssX = -9999;
let lastCursorCssY = -9999;
let lastCursorOverHit = false;
let gazeRafQueued = false;

// Timers & RAF handles
let dragLimpTimer = null;
let swingRaf = null;
let offsetRaf = null;
let chairTimer = null;
let dropRaf = null;
let isLandingClip = false;

// Walking & natural intermittent patrol
let walkRaf = null;
let isWalking = false;
let activeWalkTargetPhysX = null;
let patrolRestTimer = null;

// Click / 3-poke / double-click discrimination + UIPI-safe pointer capture
let pointerDown = false;
let activeDragPointerId = null;
let downClientX = 0;
let downClientY = 0;
let movedBeyondClick = false;
let tapBurstCount = 0;
let tapBurstTimer = null;
let lastBurstClientY = 0;
let slowPokeTimes = [];

function releaseActivePointerCapture() {
  if (activeDragPointerId !== null) {
    try {
      if (hitBox.hasPointerCapture(activeDragPointerId)) {
        hitBox.releasePointerCapture(activeDragPointerId);
      }
    } catch {}
    activeDragPointerId = null;
  }
}

function notifyWebPointerReleased(sendDragRelease) {
  releaseActivePointerCapture();
  postHost({ type: 'webPointerState', down: false });
  if (sendDragRelease && isDragging) {
    postHost({ type: 'dragRelease', dragSeq });
  }
}

function touchActivity() {
  lastActiveMs = Date.now();
}

function isSeated() {
  return !standingUpClip && (posture === 'sit_ledge' || posture === 'sit_chair');
}

function setPosture(next) {
  posture = next;
  postHost({ type: 'postureChanged', posture: next });
}

function setAnchoredWindow(winInfo) {
  anchoredWin = winInfo ? {
    hwnd: winInfo.hwnd,
    isAgyInput: !!winInfo.isAgyInput,
    winLeft: winInfo.winLeft ?? winInfo.segLeft ?? workArea.left,
    winRight: winInfo.winRight ?? winInfo.segRight ?? workArea.right,
    segLeft: winInfo.segLeft ?? winInfo.winLeft ?? workArea.left,
    segRight: winInfo.segRight ?? winInfo.winRight ?? workArea.right,
    winTop: winInfo.winTop ?? winInfo.top ?? winInfo.surfaceY ?? petPhysY
  } : null;
  postHost({
    type: 'anchorWindow',
    hwnd: anchoredWin ? anchoredWin.hwnd : 0,
    isAgyInput: anchoredWin ? anchoredWin.isAgyInput : false
  });
}

function getAnchoredWalkBounds() {
  if (!anchoredWin) return null;
  const edgePad = Math.max(anchoredWin.isAgyInput ? 24 : 32, config.petHeightPx * 0.21) * dpiScale;
  const segPad = (anchoredWin.isAgyInput ? 12 : 16) * dpiScale;
  const l = Math.max(anchoredWin.winLeft + edgePad, (anchoredWin.segLeft ?? anchoredWin.winLeft) + segPad);
  const r = Math.min(anchoredWin.winRight - edgePad, (anchoredWin.segRight ?? anchoredWin.winRight) - segPad);
  return { l, r, span: r - l };
}

/** 仅用于启动右缘偷瞄：猫手扒墙切边 (manifest peek_wall_x_720) 0px 贴死显示器物理右边界 */
function getPeekRightFlushPhysX() {
  const m = skinLoader.manifest;
  const refCx = m?.ref_center_x ?? 625;
  const refH = m?.ref_stand_height_px ?? 656;
  const wallX720 = m?.clips?.peek_popout?.peek_wall_x_720 ?? m?.peek_wall_x_720 ?? 895;
  const rightMarginCss = ((wallX720 - refCx) / refH) * config.petHeightPx;
  const screenRight = Math.max(workArea.right, monitorBounds.right);
  return screenRight - rightMarginCss * dpiScale;
}

/** 任务栏右侧安全边界：极紧凑贴右不遮挡，同时确保走动不切手 */
function getSafeRightBoundPhysX() {
  const safeRightPadCss = Math.max(52, config.petHeightPx * 0.35);
  return workArea.right - safeRightPadCss * dpiScale;
}

function getPatrolLeftBoundPhysX() {
  const safeRight = getSafeRightBoundPhysX();
  const minLeftPad = Math.max(52, config.petHeightPx * 0.35) * dpiScale;
  const widthCss = Math.max(260, config.patrolLeftLimitPx || 520);
  return Math.max(workArea.left + minLeftPad, safeRight - widthCss * dpiScale);
}

function getSleepSafeRightPhysX() {
  const sleepPadCss = Math.max(115, config.petHeightPx * 0.64);
  return workArea.right - sleepPadCss * dpiScale;
}

function isOnTaskbarLevel() {
  return !anchoredWin && Math.abs(petPhysY - workArea.bottom) <= 10 * dpiScale;
}

function applySkinLayoutAndReport() {
  layout = skinLoader.applyLayout(config.petHeightPx, { hitBox, zzzLayer });
  if (!layout) return;

  petRoot.style.transform = `translate(${layout.anchorX}px, ${layout.anchorY}px)`;
  if (posture === 'sit_ledge') visualOffsetY = skinLoader.getSitHipOffsetPx(config.petHeightPx);
  else if (posture === 'sleep') visualOffsetY = skinLoader.getSleepFlatOffsetPx(config.petHeightPx);
  else visualOffsetY = 0;

  updateOffsetAndTopSlot();
  updateMotionTransform();
  updateOcclusionMask();
  reportLayoutToHost();
}

function reportLayoutToHost() {
  if (!layout) return;
  const hb = layout.hitBoxLocal;
  let topAdjust = hb.y + visualOffsetY;
  let heightAdjust = hb.h;
  if (posture === 'sleep') {
    heightAdjust = Math.round(config.petHeightPx * 0.56);
    topAdjust = -heightAdjust + visualOffsetY + 6;
  }

  const hitRect = {
    x: layout.anchorX + hb.x,
    y: layout.anchorY + topAdjust,
    w: hb.w,
    h: heightAdjust
  };

  postHost({
    type: 'layoutMetrics',
    canvasW: layout.canvasW,
    canvasH: layout.canvasH,
    anchorX: layout.anchorX,
    anchorY: layout.anchorY,
    eyeOffsetY: layout.eyeOffsetY - visualOffsetY,
    pinchOffset: layout.pinchOffset,
    hitRects: [hitRect]
  });
}

function updateTopSlotHorizontalClamp() {
  const halfBubbleMax = 122;
  const rightSpaceCss = (workArea.right - petPhysX) / dpiScale;
  const leftSpaceCss = (petPhysX - workArea.left) / dpiScale;
  let shiftX = 0;
  if (rightSpaceCss < halfBubbleMax) {
    shiftX = -(halfBubbleMax - rightSpaceCss);
  } else if (leftSpaceCss < halfBubbleMax) {
    shiftX = (halfBubbleMax - leftSpaceCss);
  }
  topSlotEl.style.left = shiftX.toFixed(1) + 'px';
}

function updateOffsetAndTopSlot() {
  petOffset.style.transform = `translateY(${visualOffsetY.toFixed(2)}px)`;
  const sitFollow = (posture === 'sit_ledge') ? (visualOffsetY * 0.55) : 0;
  const headTop = -config.petHeightPx - 10 + sitFollow;
  topSlot.setAnchorTop(headTop);
  const propSide = (petPhysX - workArea.left) < (140 * dpiScale) ? 'right' : 'left';
  workProps.setLayout(config.petHeightPx, propSide);
  updateTopSlotHorizontalClamp();
}

function updateMotionTransform() {
  const mx = mirror ? -1 : 1;
  petMotion.style.transform = `scaleX(${mx}) rotate(${swingAngle.toFixed(2)}deg)`;
}

function clearStageMask() {
  if (occMaskApplied && stageEl) {
    stageEl.style.mask = '';
    stageEl.style.webkitMask = '';
    occMaskApplied = false;
  }
}

function updateOcclusionMask() {
  if (!stageEl || !occMaskHole || !layout) return;
  if (!occlusionRenderRect || occAlpha <= 0.002) {
    clearStageMask();
    if (occTargetAlpha === 0) occlusionRenderRect = null;
    return;
  }

  const W = layout.canvasW;
  const H = layout.canvasH;
  const winLeftPhys = Math.round(petPhysX - layout.anchorX * dpiScale);
  const winTopPhys = Math.round(petPhysY - layout.anchorY * dpiScale);
  const x = (occlusionRenderRect.left - winLeftPhys) / dpiScale;
  const y = (occlusionRenderRect.top - winTopPhys) / dpiScale;
  const w = (occlusionRenderRect.right - occlusionRenderRect.left) / dpiScale;
  const h = (occlusionRenderRect.bottom - occlusionRenderRect.top) / dpiScale;

  if (w <= 0 || h <= 0 || x + w <= 0 || y + h <= 0 || x >= W || y >= H) {
    clearStageMask();
    return;
  }

  if (occMaskEl && occMaskBg && (W !== occMaskW || H !== occMaskH)) {
    occMaskW = W;
    occMaskH = H;
    occMaskEl.setAttribute('width', String(W));
    occMaskEl.setAttribute('height', String(H));
    occMaskBg.setAttribute('width', String(W));
    occMaskBg.setAttribute('height', String(H));
  }

  const r = Math.max(0, Math.min(10, w * 0.5, h * 0.5));
  // Smooth ease-out curve matching Antigravity's menu CSS fade
  const eased = occTargetAlpha > 0
    ? 1 - Math.pow(1 - occAlpha, 2)
    : occAlpha * occAlpha;

  occMaskHole.setAttribute('x', x.toFixed(1));
  occMaskHole.setAttribute('y', y.toFixed(1));
  occMaskHole.setAttribute('width', w.toFixed(1));
  occMaskHole.setAttribute('height', h.toFixed(1));
  occMaskHole.setAttribute('rx', r.toFixed(1));
  occMaskHole.setAttribute('ry', r.toFixed(1));
  occMaskHole.setAttribute('fill-opacity', Math.max(0, Math.min(1, eased)).toFixed(3));

  if (!occMaskApplied) {
    stageEl.style.mask = 'url(#occlusionMask)';
    stageEl.style.webkitMask = 'url(#occlusionMask)';
    occMaskApplied = true;
  }
}

function setOcclusionTarget(rect) {
  if (rect) {
    occlusionPhysRect = rect;
    occlusionRenderRect = rect;
    occTargetAlpha = 1;
  } else {
    occlusionPhysRect = null;
    occTargetAlpha = 0;
  }

  if (!occFadeRaf) {
    occLastTickMs = performance.now();
    const tick = (now) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - occLastTickMs) / 1000));
      occLastTickMs = now;
      if (occTargetAlpha > occAlpha) {
        occAlpha = Math.min(1, occAlpha + dt / 0.072);
      } else if (occTargetAlpha < occAlpha) {
        occAlpha = Math.max(0, occAlpha - dt / 0.088);
      }
      updateOcclusionMask();
      if (Math.abs(occTargetAlpha - occAlpha) > 0.002) {
        occFadeRaf = requestAnimationFrame(tick);
      } else {
        occAlpha = occTargetAlpha;
        occFadeRaf = null;
        updateOcclusionMask();
      }
    };
    occFadeRaf = requestAnimationFrame(tick);
  }
  updateOcclusionMask();
}

function movePetWorld(x, y) {
  petPhysX = x;
  petPhysY = y;
  updateOcclusionMask();
  updateTopSlotHorizontalClamp();
  postHost({ type: 'movePet', x: petPhysX, y: petPhysY });
}

function tweenVisualOffset(targetY, delayMs, durMs) {
  if (offsetRaf) { cancelAnimationFrame(offsetRaf); offsetRaf = null; }
  const tStart = performance.now() + delayMs;
  let captured = false;
  let fromY = visualOffsetY;
  function step(now) {
    if (now < tStart) { offsetRaf = requestAnimationFrame(step); return; }
    if (!captured) { captured = true; fromY = visualOffsetY; }
    const p = Math.min(1, (now - tStart) / Math.max(1, durMs));
    const ease = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
    visualOffsetY = fromY + (targetY - fromY) * ease;
    updateOffsetAndTopSlot();
    if (p < 1) {
      offsetRaf = requestAnimationFrame(step);
    } else {
      offsetRaf = null;
      visualOffsetY = targetY;
      updateOffsetAndTopSlot();
      reportLayoutToHost();
    }
  }
  offsetRaf = requestAnimationFrame(step);
}

function setChair(visible, withSquish = false) {
  if (chairTimer) { clearTimeout(chairTimer); chairTimer = null; }
  chairProp.classList.remove('squish');
  if (visible) {
    chairProp.classList.add('in');
    if (withSquish) {
      chairTimer = setTimeout(() => {
        chairProp.classList.remove('squish');
        void chairProp.offsetWidth;
        chairProp.classList.add('squish');
      }, 360);
    }
  } else {
    chairProp.classList.remove('in');
  }
}

function stopWalking(clearRestTimer = true) {
  isWalking = false;
  activeWalkTargetPhysX = null;
  if (walkRaf) { cancelAnimationFrame(walkRaf); walkRaf = null; }
  if (clearRestTimer && patrolRestTimer) { clearTimeout(patrolRestTimer); patrolRestTimer = null; }
  mirror = false;
  updateMotionTransform();
}

function cancelAllMotion() {
  stopWalking(true);
  standingUpClip = null;
  pendingStandCallback = null;
  if (dropRaf) { cancelAnimationFrame(dropRaf); dropRaf = null; }
  isLandingClip = false;
  if (dragLimpTimer) { clearTimeout(dragLimpTimer); dragLimpTimer = null; }
  if (offsetRaf) { cancelAnimationFrame(offsetRaf); offsetRaf = null; }
  if (chairTimer) { clearTimeout(chairTimer); chairTimer = null; }
  swingAngle = 0;
  swingVel = 0;
}

function triggerQBounce() {
  petBounce.classList.remove('q-boing');
  void petBounce.offsetWidth;
  petBounce.classList.add('q-boing');
}

function spawnStarParticles(canvasX, canvasY, count = 5) {
  const colors = ['#74b9ff', '#a29bfe', '#c56cf0', '#70a1ff', '#ffeaa7'];
  for (let i = 0; i < count; i++) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.classList.add('star-fx');
    svg.style.left = canvasX + 'px';
    svg.style.top = canvasY + 'px';
    const ang = (Math.PI * 2 * i / count) + (Math.random() - 0.5) * 0.7;
    const dist = 24 + Math.random() * 26;
    svg.style.setProperty('--dx', (Math.cos(ang) * dist).toFixed(1) + 'px');
    svg.style.setProperty('--dy', (Math.sin(ang) * dist - 14).toFixed(1) + 'px');
    const c = colors[Math.floor(Math.random() * colors.length)];
    svg.innerHTML = `<path fill="${c}" d="M12 1 L14.8 9.2 L23 12 L14.8 14.8 L12 23 L9.2 14.8 L1 12 L9.2 9.2 Z"/>`;
    fxLayer.appendChild(svg);
    setTimeout(() => svg.remove(), 720);
  }
}

function refreshGaze() {
  if (!layout || hiddenForFullscreen) return;
  if (!config.gazeEnabled) {
    skinLoader.releaseAllGazeSheets();
    gaze.hide(false, player.currentVideo);
    return;
  }
  if (player.curKey === 'idle' || player.curKey === 'sit_work') {
    skinLoader.ensureGazeSheet(player.curKey === 'sit_work' ? 'sit' : 'idle', true);
  }
  const eligible = !isDragging && !dropRaf && !isWalking && !mirror;
  gaze.update({
    enabled: config.gazeEnabled,
    eligible,
    curKey: player.curKey,
    curVideo: player.currentVideo,
    petH: config.petHeightPx,
    eyeCssX: layout.anchorX,
    eyeCssY: layout.anchorY - layout.eyeOffsetY + visualOffsetY,
    cursorCssX: lastCursorCssX,
    cursorCssY: lastCursorCssY,
    maxRadiusPx: config.gazeRadiusPx
  });
}

function scheduleGazeFrame() {
  if (gazeRafQueued) return;
  gazeRafQueued = true;
  requestAnimationFrame(() => {
    gazeRafQueued = false;
    refreshGaze();
  });
}

// ========== 通用平滑走动工具（支持任务栏与移动中的窗口/AGY输入框顶沿） ==========
function walkToX(targetPhysX, { speedCssPerSec = 90, rate = 1.15, floorY = null, onArrived = null } = {}) {
  stopWalking(false);
  const yTarget = floorY ?? (anchoredWin ? anchoredWin.winTop : workArea.bottom);
  if (Math.abs(petPhysX - targetPhysX) < 4 * dpiScale) {
    movePetWorld(targetPhysX, yTarget);
    onArrived?.();
    return;
  }

  const dir = targetPhysX < petPhysX ? -1 : 1;
  isWalking = true;
  activeWalkTargetPhysX = targetPhysX;
  mirror = dir < 0;
  updateMotionTransform();
  player.showClip('walk_right', { loop: true, rate });

  let lastT = performance.now();
  function step(now) {
    if (!isWalking) return;
    const dt = Math.min(0.05, (now - lastT) / 1000);
    lastT = now;
    const curY = anchoredWin ? anchoredWin.winTop : yTarget;
    let clampedTarget = activeWalkTargetPhysX ?? targetPhysX;
    if (anchoredWin) {
      const wb = getAnchoredWalkBounds();
      if (!wb || wb.span < 16 * dpiScale) {
        isWalking = false;
        activeWalkTargetPhysX = null;
        walkRaf = null;
        mirror = false;
        updateMotionTransform();
        onArrived?.();
        return;
      }
      clampedTarget = Math.max(wb.l, Math.min(wb.r, clampedTarget));
    }

    const nextX = petPhysX + dir * speedCssPerSec * dpiScale * dt;
    if ((dir < 0 && nextX <= clampedTarget) || (dir > 0 && nextX >= clampedTarget)) {
      movePetWorld(clampedTarget, curY);
      isWalking = false;
      activeWalkTargetPhysX = null;
      walkRaf = null;
      mirror = false;
      updateMotionTransform();
      onArrived?.();
      return;
    }
    movePetWorld(nextX, curY);
    walkRaf = requestAnimationFrame(step);
  }
  walkRaf = requestAnimationFrame(step);
}

// ========== 状态机闭环 ==========
function ensureStandingThen(afterFn) {
  // Already playing an exit/wake-up clip -> NEVER restart from frame 0 ("pushed back down" bug)!
  // Just update the completion callback so she finishes getting up seamlessly.
  if (standingUpClip && player.curKey === standingUpClip) {
    pendingStandCallback = afterFn;
    return;
  }

  cancelAllMotion();
  mirror = false;
  const speed = config.transitionSpeed || 1.5;
  const tweens = skinLoader.manifest?.anchor_tweens || {};

  const finishStandUp = (extraCleanup = null) => {
    standingUpClip = null;
    const cb = pendingStandCallback;
    pendingStandCallback = null;
    extraCleanup?.();
    setPosture('stand');
    visualOffsetY = 0;
    updateOffsetAndTopSlot();
    reportLayoutToHost();
    cb?.();
  };

  if (posture === 'sit_ledge') {
    standingUpClip = 'sit_to_idle';
    pendingStandCallback = afterFn;
    const durMs = ((skinLoader.manifest?.clips?.sit_to_idle?.duration_s ?? 4.0) * 1000) / speed;
    const tw = tweens.sit_to_idle_ledge || { delay_ratio: 0.24, dur_ratio: 0.32 };
    tweenVisualOffset(0, durMs * tw.delay_ratio, durMs * tw.dur_ratio);
    player.showClip('sit_to_idle', {
      loop: false, rate: speed, onEnded: () => finishStandUp()
    });
  } else if (posture === 'sit_chair') {
    standingUpClip = 'sit_to_idle';
    pendingStandCallback = afterFn;
    const durMs = ((skinLoader.manifest?.clips?.sit_to_idle?.duration_s ?? 4.0) * 1000) / speed;
    chairTimer = setTimeout(() => setChair(false), durMs * 0.28);
    player.showClip('sit_to_idle', {
      loop: false, rate: speed, onEnded: () => finishStandUp(() => setChair(false))
    });
  } else if (posture === 'sleep') {
    standingUpClip = 'sleep_to_idle';
    pendingStandCallback = afterFn;
    const wakeDurMs = ((skinLoader.manifest?.clips?.sleep_to_idle?.duration_s ?? 6.0) * 1000) / speed;
    const tw = tweens.sleep_to_idle || { delay_ratio: 0.30, dur_ratio: 0.12 };
    tweenVisualOffset(0, wakeDurMs * tw.delay_ratio, wakeDurMs * tw.dur_ratio);
    player.showClip('sleep_to_idle', {
      loop: false, rate: speed, onEnded: () => finishStandUp()
    });
  } else if (posture === 'approval') {
    standingUpClip = 'approval_exit';
    pendingStandCallback = afterFn;
    player.showClip('approval_exit', {
      loop: false, rate: speed, onEnded: () => finishStandUp()
    });
  } else {
    setChair(false);
    setPosture('stand');
    visualOffsetY = 0;
    updateOffsetAndTopSlot();
    afterFn();
  }
}

function playIdleImmediate(schedulePatrol = true) {
  setChair(false);
  setPosture('stand');
  mirror = false;
  visualOffsetY = 0;
  resumeIntent = 'idle';
  topSlot.setWorking(false);
  updateOffsetAndTopSlot();
  reportLayoutToHost();
  player.showClip('idle', { loop: true, rate: 1.0 });
  if (schedulePatrol && config.patrolEnabled) {
    scheduleNextPatrolCycle();
  }
}

function resumeSitWork(startEpochMs = null) {
  resumeIntent = 'work';
  const ts = startEpochMs ?? (telemetryWorking && telemetryWorkStartMs > 0 ? telemetryWorkStartMs : null);
  topSlot.setWorking(true, ts);
  touchActivity();
  player.showClip('sit_work', { loop: true, rate: 1.0 });
}

function goIdle() {
  touchActivity();
  resumeIntent = 'idle';
  topSlot.setWorking(false);
  ensureStandingThen(() => playIdleImmediate(true));
}

function goPeekEntrance() {
  touchActivity();
  cancelAllMotion();
  setAnchoredWindow(null);
  setChair(false);
  mirror = false;
  setPosture('stand');
  visualOffsetY = 0;
  topSlot.setWorking(false);
  updateOffsetAndTopSlot();
  movePetWorld(getPeekRightFlushPhysX(), workArea.bottom);
  reportLayoutToHost();
  player.showClip('peek_popout', {
    loop: false,
    rate: config.transitionSpeed || 1.5,
    onEnded: () => {
      postHost({ type: 'log', msg: 'peek_popout v5 ended -> seamless in-place idle (zero slide)' });
      startupFinished = true;
      postHost({ type: 'playSound', kind: 'greeting' });
      if (telemetryWorking) {
        enterTelemetryWork(telemetryWorkStartMs, '开工啦！星米坐好陪你干活~');
      } else {
        playIdleImmediate(true);
        topSlot.say('喵~ 星米 2.0 报到，桌面已接管！', 2.6);
      }
    }
  });
}

function goSitLedge(onTaskbar = true, quiet = false) {
  touchActivity();
  if (!standingUpClip && posture === 'sit_ledge') { resumeSitWork(); return; }
  ensureStandingThen(() => {
    setChair(false);
    if (onTaskbar) {
      setAnchoredWindow(null);
      const clampedX = Math.min(getSafeRightBoundPhysX(), Math.max(workArea.left + 84 * dpiScale, petPhysX));
      movePetWorld(clampedX, workArea.bottom);
    }
    const speed = config.transitionSpeed || 1.5;
    const durMs = ((skinLoader.manifest?.clips?.idle_to_sit?.duration_s ?? 4.0) * 1000) / speed;
    const tw = skinLoader.manifest?.anchor_tweens?.idle_to_sit_ledge || { delay_ratio: 0.25, dur_ratio: 0.31 };
    const dy = skinLoader.getSitHipOffsetPx(config.petHeightPx);
    tweenVisualOffset(dy, durMs * tw.delay_ratio, durMs * tw.dur_ratio);
    player.showClip('idle_to_sit', {
      loop: false, rate: speed, onEnded: () => {
        setPosture('sit_ledge');
        visualOffsetY = dy;
        updateOffsetAndTopSlot();
        reportLayoutToHost();
        resumeSitWork();
        if (!quiet) {
          const msg = anchoredWin
            ? (anchoredWin.isAgyInput
              ? '坐稳 Antigravity 输入框顶沿啦，打字的时候就在上边陪着你~'
              : '坐稳窗口顶沿啦！拖动或关闭窗口试试看~')
            : '坐稳任务栏顶沿啦，干活陪着你~';
          topSlot.say(msg, 2.6);
        }
      }
    });
    if (config.gazeEnabled) skinLoader.ensureGazeSheet('sit', true);
  });
}

function goSitChair(quiet = false) {
  touchActivity();
  setAnchoredWindow(null);
  if (!standingUpClip && posture === 'sit_chair') { setChair(true, true); resumeSitWork(); return; }
  ensureStandingThen(() => {
    const speed = config.transitionSpeed || 1.5;
    const durMs = ((skinLoader.manifest?.clips?.idle_to_sit?.duration_s ?? 4.0) * 1000) / speed;
    chairTimer = setTimeout(() => setChair(true, true), durMs * 0.16);
    player.showClip('idle_to_sit', {
      loop: false, rate: speed, onEnded: () => {
        setPosture('sit_chair');
        visualOffsetY = 0;
        setChair(true, false);
        updateOffsetAndTopSlot();
        reportLayoutToHost();
        resumeSitWork();
        if (!quiet) topSlot.say('咻——专属转椅滑过来接住啦！', 2.4);
      }
    });
    if (config.gazeEnabled) skinLoader.ensureGazeSheet('sit', true);
  });
}

function goSleep(isAuto = false) {
  if (!standingUpClip && posture === 'sleep') return;
  if (!isAuto) touchActivity();
  ensureStandingThen(() => {
    setChair(false);
    topSlot.setWorking(false);
    resumeIntent = 'idle';

    const startSleepClip = () => {
      const speed = config.transitionSpeed || 1.5;
      const durMs = ((skinLoader.manifest?.clips?.idle_to_sleep?.duration_s ?? 4.0) * 1000) / speed;
      const tw = skinLoader.manifest?.anchor_tweens?.idle_to_sleep || { delay_ratio: 0.34, dur_ratio: 0.34 };
      const dy = skinLoader.getSleepFlatOffsetPx(config.petHeightPx);
      tweenVisualOffset(dy, durMs * tw.delay_ratio, durMs * tw.dur_ratio);
      player.showClip('idle_to_sleep', {
        loop: false, rate: speed, onEnded: () => {
          setPosture('sleep');
          visualOffsetY = dy;
          updateOffsetAndTopSlot();
          reportLayoutToHost();
          player.showClip('sleep_loop', { loop: true, rate: 1.0 });
          topSlot.say(anchoredWin ? '趴在窗口顶沿补个觉…呼呼…' : '困困…先贴边眯一会儿…', 2.2);
        }
      });
    };

    const maxSleepX = anchoredWin
      ? Math.min(getSleepSafeRightPhysX(), (anchoredWin.segRight ?? anchoredWin.winRight) - 48 * dpiScale)
      : getSleepSafeRightPhysX();
    if (petPhysX > maxSleepX + 6 * dpiScale) {
      walkToX(maxSleepX, { speedCssPerSec: 90, rate: 1.15, floorY: petPhysY, onArrived: startSleepClip });
    } else {
      startSleepClip();
    }
  });
}

function goApprovalToggle() {
  touchActivity();
  if (!standingUpClip && posture === 'approval') {
    resumeIntent = 'idle';
    topSlot.say('收到放行！大牌子收好咯~', 2.2);
    goIdle();
    return;
  }
  ensureStandingThen(() => {
    resumeIntent = 'approval';
    topSlot.setWorking(false);
    player.showClip('approval_enter', {
      loop: false, rate: config.transitionSpeed || 1.5, onEnded: () => {
        setPosture('approval');
        player.showClip('approval_loop', { loop: true, rate: 1.0 });
        topSlot.say('主人！卡在待审批啦，快来看一眼！', 2.8);
      }
    });
  });
}

function goPatHead() {
  touchActivity();
  triggerQBounce();
  if (isSeated()) {
    player.showClip('sit_pat_head', { loop: false, rate: 1.25, onEnded: () => resumeSitWork() });
    topSlot.say('嗯哼~ 干活被摸头奖励了，继续努力！', 2.4);
    return;
  }
  ensureStandingThen(() => {
    player.showClip('pat_head', { loop: false, rate: 1.25, onEnded: () => playIdleImmediate(true) });
    topSlot.say('嗯哼~ 摸头好评，尾巴忍不住甩起来了！', 2.4);
  });
}

function goPokeShy() {
  touchActivity();
  triggerQBounce();
  if (isSeated()) {
    player.showClip('sit_poke_shy', { loop: false, rate: 1.3, onEnded: () => resumeSitWork() });
    topSlot.say('喂！正在认真帮主人干活呢，别捣乱啦！', 2.4);
    return;
  }
  ensureStandingThen(() => {
    player.showClip('poke_shy', { loop: false, rate: 1.3, onEnded: () => playIdleImmediate(true) });
    topSlot.say('喂！别一直戳啦，再戳咬你手哦！', 2.4);
  });
}

function goErrorDizzy() {
  touchActivity();
  if (isSeated()) {
    player.showClip('sit_error_dizzy', { loop: false, rate: 1.25, onEnded: () => resumeSitWork() });
    topSlot.say('呜哇！上下文偏高/工具重试中，先晕一下~', 2.6);
    return;
  }
  ensureStandingThen(() => {
    player.showClip('error_dizzy', { loop: false, rate: 1.25, onEnded: () => playIdleImmediate(true) });
    topSlot.say('呜哇！任务中断报错啦，主人来看看！', 2.6);
  });
}

function enterTelemetryWork(startEpochMs, introMsg = '') {
  touchActivity();
  resumeIntent = 'work';
  if (startEpochMs && startEpochMs > 0) telemetryWorkStartMs = startEpochMs;
  topSlot.setWorking(true, telemetryWorkStartMs || Date.now());
  if (isDragging || dropRaf) return;
  if (isSeated()) {
    resumeSitWork(telemetryWorkStartMs);
    if (introMsg) topSlot.say(introMsg, 2.2);
    return;
  }
  if (anchoredWin) {
    goSitLedge(false, true);
  } else if (isOnTaskbarLevel() || config.dropMode === 'gravity') {
    goSitLedge(true, true);
  } else {
    goSitChair(true);
  }
  if (introMsg) topSlot.say(introMsg, 2.2);
}

function playGoodbyeMagic(isRealExit = true, reason = 'manual') {
  if (isExitingMagic) return;
  isExitingMagic = true;
  cancelAllMotion();
  if (exitSparkleTimer) { clearTimeout(exitSparkleTimer); exitSparkleTimer = null; }
  if (occFadeRaf) { cancelAnimationFrame(occFadeRaf); occFadeRaf = null; }
  occlusionPhysRect = null;
  occlusionRenderRect = null;
  occTargetAlpha = 0;
  occAlpha = 0;
  clearStageMask();
  isDragging = false;
  pointerDown = false;
  dragPhase = 'none';
  swingAngle = 0;
  petRoot.classList.remove('dragging');

  setAnchoredWindow(null);
  gaze.hide(true, player.currentVideo);
  setChair(false);
  workProps.setVisible(false);
  zzzLayer.classList.remove('show');
  topSlot.setWorking(false);
  mirror = false;
  setPosture('stand');
  visualOffsetY = 0;
  updateOffsetAndTopSlot();
  updateMotionTransform();

  const spec = skinLoader.clipSpecs?.goodbye_magic;
  if (!spec || !skinLoader.clipUrls?.goodbye_magic) {
    isExitingMagic = false;
    if (isRealExit) postHost({ type: 'exitAnimationDone' });
    return;
  }

  const rate = config.transitionSpeed || spec.recommended_rate || 1.5;
  const durMs = ((spec.duration_s ?? 4.0) * 1000) / rate;
  const burstRatio = spec.sparkle_burst_ratio ?? 0.86;
  postHost({ type: 'log', msg: `goodbye_magic started (reason=${reason}, realExit=${isRealExit}, rate=${rate})` });

  const farewell = reason === 'agy_exit'
    ? 'Antigravity 收工啦，星米先溜进星空里咯~'
    : '主人拜拜！魔术星空布——咻地消失~';
  topSlot.say(farewell, Math.min(2.2, (durMs * 0.78) / 1000));

  exitSparkleTimer = setTimeout(() => {
    exitSparkleTimer = null;
    if (layout) {
      spawnStarParticles(layout.anchorX, layout.anchorY - config.petHeightPx * 0.48, 10);
    }
  }, Math.max(200, Math.round(durMs * burstRatio)));

  let finished = false;
  let demoSafetyTimer = null;
  const finishGoodbye = () => {
    if (finished) return;
    finished = true;
    if (demoSafetyTimer) { clearTimeout(demoSafetyTimer); demoSafetyTimer = null; }
    const cur = player.currentVideo;
    if (cur) {
      cur.classList.remove('show', 'staging');
      cur.pause();
    }
    if (isRealExit) {
      postHost({ type: 'log', msg: `goodbye_magic finished (${reason}) -> exitAnimationDone` });
      postHost({ type: 'exitAnimationDone' });
    } else {
      setTimeout(() => {
        isExitingMagic = false;
        goPeekEntrance();
      }, 420);
    }
  };
  if (!isRealExit) {
    demoSafetyTimer = setTimeout(finishGoodbye, Math.round(durMs + 1400));
  }

  player.showClip('goodbye_magic', {
    loop: false,
    rate,
    onEnded: finishGoodbye
  });
}

function goDoneCheer(customMsg = '') {
  touchActivity();
  resumeIntent = 'idle';
  topSlot.setWorking(false);
  workProps.setVisible(false);
  ensureStandingThen(() => {
    player.showClip('done_cheer', { loop: false, rate: 1.35, onEnded: () => playIdleImmediate(true) });
    topSlot.say(customMsg || '搞定收工！这次干得超漂亮，快夸我~', 3.0);
  });
}

// ========== 自然间歇巡逻（任务栏 + 窗口顶沿 / AGY输入框无遮挡段 · 绝不踩空） ==========
function applyPatrolSwitchChanged(enabled) {
  if (patrolRestTimer) { clearTimeout(patrolRestTimer); patrolRestTimer = null; }
  if (!enabled) {
    if (isWalking) {
      stopWalking(true);
      if (posture === 'stand') player.showClip('idle', { loop: true, rate: 1.0 });
    }
    return;
  }

  if (posture !== 'stand' || isDragging || dropRaf || isExitingMagic) return;
  if (isOnTaskbarLevel()) {
    const rBound = getSafeRightBoundPhysX();
    const lBound = getPatrolLeftBoundPhysX();
    if (petPhysX < lBound - 6 * dpiScale || petPhysX > rBound + 6 * dpiScale) {
      topSlot.say('巡逻开启，空闲了慢慢溜达回范围里~', 2.2);
      scheduleNextPatrolCycle(1200);
      return;
    }
  } else if (!anchoredWin) {
    return;
  }
  topSlot.say(anchoredWin ? '巡逻开启啦，我会在窗沿上来回散步哦~' : '巡逻开启啦，空闲时会偶尔溜达两步~', 2.2);
  doOnePatrolStroll(true);
}

function scheduleNextPatrolCycle(customDelayMs = null) {
  if (patrolRestTimer) { clearTimeout(patrolRestTimer); patrolRestTimer = null; }
  if (!config.patrolEnabled || posture !== 'stand' || isDragging || dropRaf || hiddenForFullscreen || isExitingMagic) return;

  if (anchoredWin) {
    const wb = getAnchoredWalkBounds();
    if (!wb || wb.span < 64 * dpiScale) return;
    const restMs = customDelayMs ?? (6500 + Math.random() * 6500);
    patrolRestTimer = setTimeout(() => {
      patrolRestTimer = null;
      if (config.patrolEnabled && posture === 'stand' && anchoredWin && !isDragging && !dropRaf && !hiddenForFullscreen && !isExitingMagic) {
        doOnePatrolStroll(true);
      }
    }, restMs);
    return;
  }

  // 任务栏以外的悬空位置不触发自动巡逻
  if (!isOnTaskbarLevel()) return;

  const isOutsideRange = petPhysX < getPatrolLeftBoundPhysX() - 6 * dpiScale || petPhysX > getSafeRightBoundPhysX() + 6 * dpiScale;
  // 若被抓出巡逻范围：绝不立刻弹回，等真正闲下来歇 5~9 秒后再慢慢走回去！
  const restMs = customDelayMs ?? (isOutsideRange ? (5000 + Math.random() * 4000) : (8000 + Math.random() * 10000));

  patrolRestTimer = setTimeout(() => {
    patrolRestTimer = null;
    if (config.patrolEnabled && posture === 'stand' && isOnTaskbarLevel() && !isDragging && !dropRaf && !hiddenForFullscreen && !isExitingMagic) {
      doOnePatrolStroll(true);
    }
  }, restMs);
}

function doOnePatrolStroll(continueCycle) {
  if (anchoredWin) {
    const wb = getAnchoredWalkBounds();
    if (!wb || wb.span < 64 * dpiScale) return;

    const minStep = Math.min(wb.span * 0.35, 76 * dpiScale);
    const maxStep = Math.min(wb.span * 0.85, 240 * dpiScale);
    const spaceLeft = Math.max(0, petPhysX - wb.l);
    const spaceRight = Math.max(0, wb.r - petPhysX);

    let goLeft;
    if (spaceLeft < minStep && spaceRight < minStep) {
      goLeft = spaceLeft > spaceRight;
    } else if (spaceLeft < minStep) {
      goLeft = false;
    } else if (spaceRight < minStep) {
      goLeft = true;
    } else {
      goLeft = Math.random() < 0.5;
    }

    const avail = goLeft ? spaceLeft : spaceRight;
    const step = Math.min(avail, minStep + Math.random() * Math.max(10, maxStep - minStep));
    let target = goLeft ? (petPhysX - step) : (petPhysX + step);
    target = Math.max(wb.l, Math.min(wb.r, target));

    walkToX(target, {
      speedCssPerSec: 78,
      rate: 1.12,
      floorY: anchoredWin.winTop,
      onArrived: () => {
        player.showClip('idle', { loop: true, rate: 1.0 });
        if (continueCycle && config.patrolEnabled) {
          scheduleNextPatrolCycle();
        }
      }
    });
    return;
  }

  // 非窗沿态仅在任务栏底边范围内巡逻
  if (!isOnTaskbarLevel()) return;

  const curRight = getSafeRightBoundPhysX();
  const curLeft = getPatrolLeftBoundPhysX();
  const floorY = workArea.bottom;

  let target;
  let speedCss = 86;

  if (petPhysX < curLeft - 4 * dpiScale || petPhysX > curRight + 4 * dpiScale) {
    // Gently stroll back into taskbar patrol zone when idle!
    target = petPhysX < curLeft
      ? Math.min(curRight, curLeft + (32 + Math.random() * 48) * dpiScale)
      : Math.max(curLeft, curRight - (20 + Math.random() * 36) * dpiScale);
    speedCss = 76;
  } else {
    const span = Math.max(50 * dpiScale, curRight - curLeft);
    const minStep = Math.min(span * 0.40, 90 * dpiScale);
    const maxStep = Math.min(span * 0.85, 290 * dpiScale);
    const spaceLeft = petPhysX - curLeft;
    const spaceRight = curRight - petPhysX;
    let goLeft;
    if (spaceLeft < minStep) goLeft = false;
    else if (spaceRight < minStep) goLeft = true;
    else goLeft = Math.random() < 0.5;

    const avail = goLeft ? spaceLeft : spaceRight;
    const step = Math.min(avail, minStep + Math.random() * Math.max(10, maxStep - minStep));
    target = goLeft ? (petPhysX - step) : (petPhysX + step);
    target = Math.max(curLeft, Math.min(curRight, target));
  }

  walkToX(target, {
    speedCssPerSec: speedCss,
    rate: 1.15,
    floorY,
    onArrived: () => {
      player.showClip('idle', { loop: true, rate: 1.0 });
      if (continueCycle && config.patrolEnabled) {
        scheduleNextPatrolCycle();
      }
    }
  });
}

// ========== 拎起单摆（144Hz 帧率无关）+ 真实窗沿/任务栏落点 + 通用自由落体双档着地 ==========
function startSwingLoop() {
  if (swingRaf) cancelAnimationFrame(swingRaf);
  let lastT = performance.now();
  function tick(now) {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
    lastT = now;
    const step60 = dt * 60;

    if (!isDragging) {
      swingAngle *= Math.pow(0.80, step60);
      if (Math.abs(swingAngle) < 0.08) {
        swingAngle = 0;
        updateMotionTransform();
        swingRaf = null;
        return;
      }
      updateMotionTransform();
      swingRaf = requestAnimationFrame(tick);
      return;
    }
    const target = Math.max(-26, Math.min(26, dragMouseVx * 1.15));
    const acc = (target - swingAngle) * 0.22 - swingVel * 0.30;
    swingVel += acc * step60;
    swingAngle += swingVel * step60;
    dragMouseVx *= Math.pow(0.86, step60);
    updateMotionTransform();
    swingRaf = requestAnimationFrame(tick);
  }
  swingRaf = requestAnimationFrame(tick);
}

function restoreAfterLanding(dropTarget, fromWindowDetach = false) {
  isLandingClip = false;
  const kind = dropTarget?.kind || 'taskbar';
  if (kind === 'window' && dropTarget?.hwnd) {
    if (!anchoredWin || anchoredWin.hwnd !== dropTarget.hwnd || anchoredWin.isAgyInput !== !!dropTarget.isAgyInput) {
      setAnchoredWindow(dropTarget);
    }
  } else {
    setAnchoredWindow(null);
  }

  if (resumeIntent === 'work') {
    if (kind === 'window') {
      goSitLedge(false, true);
    } else if (kind === 'taskbar') {
      if (fromWindowDetach) {
        // 工作态位置被抽走 -> 掉到底边站直 -> 自动走到右侧不遮挡安全位 -> 重新坐下继续干活！
        const safeRight = getSafeRightBoundPhysX();
        walkToX(safeRight, {
          speedCssPerSec: 102,
          rate: 1.25,
          floorY: workArea.bottom,
          onArrived: () => goSitLedge(true, true)
        });
      } else {
        goSitLedge(true, true);
      }
    } else {
      // 原地落点模式悬空微落 -> 专属转椅接住继续干活！
      goSitChair(true);
    }
  } else if (resumeIntent === 'approval') {
    ensureStandingThen(() => {
      player.showClip('approval_enter', {
        loop: false, rate: config.transitionSpeed || 1.5, onEnded: () => {
          setPosture('approval');
          player.showClip('approval_loop', { loop: true, rate: 1.0 });
        }
      });
    });
  } else {
    playIdleImmediate(true);
  }
}

function startFreeFall(targetPhysX, targetPhysY, { forceHero = false, popUpCss = 0, landTarget = null, onLanded = null } = {}) {
  cancelAllMotion();
  gaze.hide(false, player.currentVideo);
  mirror = false;
  setChair(false);
  setPosture('stand');
  visualOffsetY = 0;
  updateOffsetAndTopSlot();

  const startX = petPhysX;
  const startY = petPhysY;
  const dyCss = Math.max(0, (targetPhysY - startY) / dpiScale);
  const heroMin = skinLoader.manifest?.defaults?.hero_land_min_drop_px ?? 220;
  const useHero = forceHero || dyCss > heroMin;
  const fallMs = Math.max(240, Math.min(760, 140 + Math.sqrt(dyCss) * 28));
  const popUpPhys = popUpCss * dpiScale;

  player.showClip('fall_loop', { loop: true, rate: 1.0 });

  const t0 = performance.now();
  function step(now) {
    const p = Math.min(1, (now - t0) / fallMs);
    let nx, ny;
    if (popUpPhys > 0 && p < 0.14) {
      const rp = p / 0.14;
      nx = startX;
      ny = startY - Math.sin(rp * Math.PI) * popUpPhys;
    } else {
      const fp = popUpPhys > 0 ? (p - 0.14) / 0.86 : p;
      nx = startX + (targetPhysX - startX) * fp;
      ny = startY + (targetPhysY - startY) * (fp * fp);
    }
    movePetWorld(nx, ny);
    if (p < 1) {
      dropRaf = requestAnimationFrame(step);
    } else {
      dropRaf = null;
      swingAngle = 0;
      movePetWorld(targetPhysX, targetPhysY);
      updateMotionTransform();

      // Anchor IMMEDIATELY on touchdown (BEFORE fall_land plays) so if the target window/input box
      // vanished mid-air or vanishes during fall_land, C# immediately triggers windowDetached & preempts landing!
      isLandingClip = true;
      if (landTarget?.kind === 'window' && landTarget.hwnd) {
        setAnchoredWindow(landTarget);
      }

      const landKey = useHero ? 'fall_land_hero' : 'fall_land';
      if (layout) {
        if (useHero) {
          spawnStarParticles(layout.anchorX - 28, layout.anchorY - 8, 5);
          spawnStarParticles(layout.anchorX + 28, layout.anchorY - 8, 5);
          topSlot.say('哼，这种高度对我来说轻轻松松——三点英雄着地！', 2.6);
        } else {
          spawnStarParticles(layout.anchorX, layout.anchorY - 12, 3);
        }
      }
      player.showClip(landKey, {
        loop: false,
        rate: config.transitionSpeed || 1.5,
        onEnded: () => {
          isLandingClip = false;
          if (onLanded) onLanded();
          else playIdleImmediate(true);
        }
      });
    }
  }
  dropRaf = requestAnimationFrame(step);
}

function handleDragReleased(vxCss, fromLimp, dropTarget) {
  const startX = petPhysX;
  const startY = petPhysY;
  const throwCss = Math.max(-140, Math.min(140, vxCss * 4.5));
  const minX = workArea.left + Math.max(64, config.petHeightPx * 0.36) * dpiScale;
  const maxX = getSafeRightBoundPhysX();

  let destX = Math.max(minX, Math.min(maxX, startX + throwCss * 0.25 * dpiScale));
  let targetY = workArea.bottom;
  const target = dropTarget || { kind: 'taskbar', hwnd: 0, surfaceY: workArea.bottom, winLeft: workArea.left, winRight: workArea.right };

  if (target.kind === 'window') {
    const pad = (target.isAgyInput ? 18 : 26) * dpiScale;
    destX = Math.max(target.winLeft + pad, Math.min(target.winRight - pad, destX));
    targetY = target.surfaceY;
  } else {
    targetY = target.surfaceY ?? workArea.bottom;
  }

  const dyCss = Math.max(0, (targetY - startY) / dpiScale);
  const freefallMin = skinLoader.manifest?.defaults?.freefall_min_drop_px ?? 115;

  if (config.dropMode === 'gravity' && dyCss > freefallMin) {
    startFreeFall(destX, targetY, {
      forceHero: false,
      landTarget: target,
      onLanded: () => restoreAfterLanding(target, false)
    });
    return;
  }

  const fallMs = Math.max(220, Math.min(520, 200 + Math.sqrt(dyCss) * 18));
  const landKey = fromLimp ? 'drag_limp_land' : 'drag_land';
  isLandingClip = true;
  player.showClip(landKey, {
    loop: false,
    rate: config.transitionSpeed || 1.5,
    onEnded: () => {
      isLandingClip = false;
      restoreAfterLanding(target, false);
    }
  });

  const t0 = performance.now();
  function step(now) {
    const p = Math.min(1, (now - t0) / fallMs);
    const nx = Math.max(minX, Math.min(maxX, startX + (destX - startX) * (1 - Math.pow(1 - p, 2))));
    const ny = startY + (targetY - startY) * (p * p);
    movePetWorld(nx, ny);
    swingAngle *= 0.82;
    updateMotionTransform();
    if (p < 1) {
      dropRaf = requestAnimationFrame(step);
    } else {
      dropRaf = null;
      swingAngle = 0;
      updateMotionTransform();
      // Anchor immediately upon touching the window/input surface so vanish/move during drag_land triggers instant fall!
      if (target.kind === 'window' && target.hwnd) {
        setAnchoredWindow(target);
      }
    }
  }
  dropRaf = requestAnimationFrame(step);
}

function handleWindowDetached(reason, dropTarget) {
  const alreadyInFallOrLand = Boolean(dropRaf) || isLandingClip;
  const wasWorking = resumeIntent === 'work' || isSeated();
  const wasApproval = resumeIntent === 'approval' || posture === 'approval';
  if (wasWorking) resumeIntent = 'work';
  else if (wasApproval) resumeIntent = 'approval';

  setAnchoredWindow(null);

  if (!alreadyInFallOrLand) {
    if (layout) spawnStarParticles(layout.anchorX, layout.anchorY - config.petHeightPx * 0.55, 5);
    const msgMap = {
      squeezed: '哇！头顶挤不下掉下来啦！',
      occluded: '呜哇！被别的窗口挤下来啦！',
      dropped: '哇！脚下突然降下去啦！',
      closed: '哎呀！脚下窗口突然抽空啦！'
    };
    topSlot.say(msgMap[reason] || '哎呀！脚下踩空啦！', 2.2);
  }

  const target = dropTarget || { kind: 'taskbar', hwnd: 0, surfaceY: workArea.bottom, winLeft: workArea.left, winRight: workArea.right };
  const destX = target.kind === 'window'
    ? Math.max(target.winLeft + 28 * dpiScale, Math.min(target.winRight - 28 * dpiScale, petPhysX))
    : Math.max(workArea.left + 72 * dpiScale, Math.min(getSafeRightBoundPhysX(), petPhysX));

  startFreeFall(destX, target.surfaceY ?? workArea.bottom, {
    forceHero: false,
    popUpCss: (reason === 'closed' && !alreadyInFallOrLand) ? 14 : 0,
    landTarget: target,
    onLanded: () => restoreAfterLanding(target, true)
  });
}

// ========== 空闲久置自动贴边打盹检测 ==========
setInterval(() => {
  if (isExitingMagic) return;
  if (!config.autoSleepMinutes || config.autoSleepMinutes <= 0) return;
  if (hiddenForFullscreen || isDragging || dropRaf || isWalking) return;
  if (posture !== 'stand' || resumeIntent !== 'idle') return;
  if (!anchoredWin && !isOnTaskbarLevel()) return; // 悬空不打盹
  const idleMs = Date.now() - lastActiveMs;
  if (idleMs >= config.autoSleepMinutes * 60_000) {
    goSleep(true);
  }
}, 15_000);

// ========== 指针互动事件（悬停滚轮无抖缩放 + 单击 / 双击 / 快慢三连戳） ==========
hitBox.addEventListener('wheel', (e) => {
  if (isExitingMagic) return;
  e.preventDefault();
  touchActivity();
  const delta = e.deltaY < 0 ? 10 : -10;
  const nextH = Math.max(120, Math.min(360, config.petHeightPx + delta));
  if (nextH === config.petHeightPx) return;
  config.petHeightPx = nextH;
  applySkinLayoutAndReport();
  scheduleGazeFrame();
  postHost({ type: 'wheelResize', petHeightPx: nextH });
}, { passive: false });

hitBox.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  postHost({ type: 'openContextMenu' });
});

hitBox.addEventListener('pointerdown', (e) => {
  touchActivity();
  if (e.button === 2) {
    e.preventDefault();
    return;
  }
  if (isExitingMagic) return;
  if (e.button !== 0) return;
  e.preventDefault();
  // Safety recovery: if C# isn't dragging anymore, never allow stale JS isDragging to block interaction
  if (isDragging) {
    isDragging = false;
    petRoot.classList.remove('dragging');
  }
  activeDragPointerId = e.pointerId;
  try { hitBox.setPointerCapture(e.pointerId); } catch {}
  postHost({ type: 'webPointerState', down: true });
  pointerDown = true;
  downClientX = e.clientX;
  downClientY = e.clientY;
  movedBeyondClick = false;
});

hitBox.addEventListener('pointermove', (e) => {
  if (isDragging) {
    if ((e.buttons & 1) === 0) {
      notifyWebPointerReleased(true);
    }
    return;
  }
  if (!pointerDown) return;
  const moveDist = Math.hypot(e.clientX - downClientX, e.clientY - downClientY);
  if (moveDist > 6) {
    movedBeyondClick = true;
    pointerDown = false;
    // Keep pointer capture active throughout drag so pointerup/buttons stay 100% UIPI-proof!
    beginDrag();
  }
});

hitBox.addEventListener('pointerup', (e) => {
  if (isDragging) {
    pointerDown = false;
    notifyWebPointerReleased(true);
    return;
  }
  notifyWebPointerReleased(false);
  if (!pointerDown) return;
  pointerDown = false;
  if (movedBeyondClick) return;
  handleTap(e.clientX, e.clientY);
});

hitBox.addEventListener('pointercancel', () => {
  pointerDown = false;
  notifyWebPointerReleased(isDragging);
});

window.addEventListener('pointerup', (e) => {
  if (e.button === 0 && isDragging) {
    pointerDown = false;
    notifyWebPointerReleased(true);
  }
});

window.addEventListener('pointermove', (e) => {
  if (isDragging && (e.buttons & 1) === 0) {
    pointerDown = false;
    notifyWebPointerReleased(true);
  }
});

window.addEventListener('blur', () => {
  if (isDragging) {
    pointerDown = false;
    notifyWebPointerReleased(true);
  } else if (pointerDown) {
    pointerDown = false;
    notifyWebPointerReleased(false);
  }
});

function beginDrag() {
  touchActivity();
  if (tapBurstTimer) { clearTimeout(tapBurstTimer); tapBurstTimer = null; }
  tapBurstCount = 0;

  if (isSeated()) resumeIntent = 'work';
  else if (posture === 'approval') resumeIntent = 'approval';

  cancelAllMotion();
  setAnchoredWindow(null);
  gaze.hide(false, player.currentVideo);
  setChair(false);

  isDragging = true;
  dragSeq++;
  dragStartedAtMs = performance.now();
  lastDragMoveAtMs = dragStartedAtMs;
  mirror = false;
  setPosture('stand');
  visualOffsetY = 0;
  dragPhase = 'struggle';
  dragMouseVx = 0;
  petRoot.classList.add('dragging');
  updateOffsetAndTopSlot();
  reportLayoutToHost();

  petBounce.style.transition = 'transform 110ms cubic-bezier(.22,1.4,.36,1)';
  petBounce.style.transform = 'scale(0.90, 1.13)';
  setTimeout(() => {
    petBounce.style.transform = 'scale(1, 1)';
    setTimeout(() => { petBounce.style.transition = ''; }, 115);
  }, 80);

  const pinch = skinLoader.getPinchOffsetCss(config.petHeightPx);
  postHost({ type: 'dragStart', dragSeq, pinchCssX: pinch.x, pinchCssY: pinch.y });

  const limpDelay = skinLoader.manifest?.defaults?.drag_to_limp_ms ?? 3200;
  player.showClip('drag_struggle', { loop: true, rate: 1.0 });
  dragLimpTimer = setTimeout(() => {
    if (!isDragging) return;
    dragPhase = 'to_limp';
    player.showClip('drag_to_limp', {
      loop: false,
      rate: config.transitionSpeed || 1.5,
      onEnded: () => {
        if (!isDragging) return;
        dragPhase = 'limp';
        player.showClip('drag_limp', { loop: true, rate: 1.0 });
      }
    });
  }, limpDelay);

  startSwingLoop();
}

function handleTap(clientX, clientY) {
  touchActivity();
  spawnStarParticles(clientX, clientY, 5);
  triggerQBounce();

  // Already waking up / standing up / putting away sign -> never re-trigger from frame 0!
  if (standingUpClip && player.curKey === standingUpClip) {
    tapBurstCount = 0;
    if (tapBurstTimer) { clearTimeout(tapBurstTimer); tapBurstTimer = null; }
    if (standingUpClip === 'sleep_to_idle') {
      topSlot.say('别拍啦别拍啦，正在努力爬起来呢~', 2.0);
    }
    return;
  }

  if (posture === 'sleep') {
    tapBurstCount = 0;
    if (tapBurstTimer) { clearTimeout(tapBurstTimer); tapBurstTimer = null; }
    topSlot.say('唔…伸个大懒腰醒啦！', 2.4);
    goIdle();
    return;
  }
  if (posture === 'approval') {
    tapBurstCount = 0;
    if (tapBurstTimer) { clearTimeout(tapBurstTimer); tapBurstTimer = null; }
    topSlot.say('好耶，主人处理审批咯，收牌！', 2.4);
    resumeIntent = 'idle';
    goIdle();
    return;
  }

  tapBurstCount++;
  lastBurstClientY = clientY;
  if (tapBurstTimer) { clearTimeout(tapBurstTimer); tapBurstTimer = null; }

  if (tapBurstCount >= 3) {
    tapBurstCount = 0;
    slowPokeTimes = [];
    goPokeShy();
    return;
  }

  tapBurstTimer = setTimeout(() => {
    const count = tapBurstCount;
    tapBurstCount = 0;
    tapBurstTimer = null;

    if (count === 2) {
      slowPokeTimes = [];
      postHost({ type: 'doubleClick' });
      return;
    }

    if (!layout) return;
    const relY = (layout.anchorY + visualOffsetY) - lastBurstClientY;
    if (relY > config.petHeightPx * 0.58) {
      slowPokeTimes = [];
      goPatHead();
    } else {
      const t = performance.now();
      slowPokeTimes = slowPokeTimes.filter(ts => t - ts < 3200);
      slowPokeTimes.push(t);
      if (slowPokeTimes.length >= 3) {
        slowPokeTimes = [];
        goPokeShy();
      } else {
        const quips = isSeated()
          ? ['嘘，正在陪主人干活呢~', '别戳啦，会分心的！']
          : ['干嘛戳我呀~', '再戳我就要炸毛啦！'];
        topSlot.say(quips[Math.min(slowPokeTimes.length - 1, quips.length - 1)], 1.8);
      }
    }
  }, 240);
}

// ========== 接收 C# 外壳消息 ==========
host?.addEventListener('message', async (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;

  switch (msg.type) {
    case 'init': {
      config = { ...config, ...msg.config };
      dpiScale = msg.dpiScale || 1.0;
      workArea = msg.workArea || workArea;
      monitorBounds = msg.monitorBounds || monitorBounds;
      petPhysX = msg.petPhysX ?? petPhysX;
      petPhysY = msg.petPhysY ?? petPhysY;
      topSlot.setMiniBarMode(config.miniBarMode);
      touchActivity();

      try {
        await skinLoader.loadSkin(config.skinId);
        applySkinLayoutAndReport();
        if (config.gazeEnabled) skinLoader.ensureGazeSheet('idle', true);
        if (msg.telemetry) {
          applyTelemetrySnapshot(msg.telemetry, false);
        }
        if (config.peekOnStartup) {
          goPeekEntrance();
        } else {
          startupFinished = true;
          movePetWorld(getSafeRightBoundPhysX(), workArea.bottom);
          if (telemetryWorking) {
            enterTelemetryWork(telemetryWorkStartMs, '');
          } else {
            playIdleImmediate(true);
          }
        }
        postHost({ type: 'log', msg: `XingmiPet 2.0 ready: skin=${config.skinId}, petH=${config.petHeightPx}, clips=${Object.keys(skinLoader.clipSpecs).length}` });
      } catch (err) {
        postHost({ type: 'log', msg: `Skin load error: ${err?.message || err}` });
      }
      break;
    }

    case 'configChanged': {
      const oldH = config.petHeightPx;
      const oldPatrol = config.patrolEnabled;
      config = { ...config, ...msg.config };
      if (msg.dpiScale) dpiScale = msg.dpiScale;
      if (msg.workArea) workArea = msg.workArea;
      if (msg.monitorBounds) monitorBounds = msg.monitorBounds;
      topSlot.setMiniBarMode(config.miniBarMode);
      if (oldH !== config.petHeightPx) {
        applySkinLayoutAndReport();
      }
      if (oldPatrol !== config.patrolEnabled) {
        applyPatrolSwitchChanged(config.patrolEnabled);
      }
      scheduleGazeFrame();
      break;
    }

    case 'dpiChanged': {
      if (msg.dpiScale) dpiScale = msg.dpiScale;
      if (msg.workArea) workArea = msg.workArea;
      if (msg.monitorBounds) monitorBounds = msg.monitorBounds;
      updateOcclusionMask();
      reportLayoutToHost();
      break;
    }

    case 'cursor': {
      // Only auto-heal if drag has truly been orphaned (>500ms after dragStart with no dragMove!)
      // Never kill a freshly-started drag while an in-flight cursor message crosses dragStart!
      if (isDragging && (performance.now() - Math.max(dragStartedAtMs, lastDragMoveAtMs) > 500)) {
        isDragging = false;
        petRoot.classList.remove('dragging');
        if (dragLimpTimer) { clearTimeout(dragLimpTimer); dragLimpTimer = null; }
        dragPhase = 'none';
        playIdleImmediate(true);
      }
      lastCursorCssX = msg.localCssX;
      lastCursorCssY = msg.localCssY;
      lastCursorOverHit = !!msg.overHit;
      scheduleGazeFrame();
      if (layout) {
        const bodyCenterX = layout.anchorX;
        const bodyCenterY = layout.anchorY - config.petHeightPx * 0.52 + visualOffsetY;
        const dist = Math.hypot(lastCursorCssX - bodyCenterX, lastCursorCssY - bodyCenterY);
        const innerProtectR = Math.max(66, config.petHeightPx * 0.44);
        const outerRingR = Math.max(innerProtectR + 70, Math.min(config.gazeRadiusPx, config.petHeightPx * 1.48));
        topSlot.updatePointerProximity({
          distFromCenter: dist,
          innerProtectR,
          outerRingR,
          overHit: lastCursorOverHit,
          dragging: isDragging
        });
      }
      break;
    }

    case 'anchorMoved': {
      const dx = msg.petPhysX - petPhysX;
      petPhysX = msg.petPhysX;
      petPhysY = msg.petPhysY;
      if (isWalking && activeWalkTargetPhysX !== null && Math.abs(dx) > 0.1) {
        activeWalkTargetPhysX += dx;
      }
      if (anchoredWin) {
        anchoredWin.winLeft = msg.winLeft;
        anchoredWin.winRight = msg.winRight;
        anchoredWin.winTop = msg.winTop;
        anchoredWin.segLeft = msg.segLeft ?? msg.winLeft;
        anchoredWin.segRight = msg.segRight ?? msg.winRight;
        if (typeof msg.isAgyInput === 'boolean') anchoredWin.isAgyInput = msg.isAgyInput;
      }
      if (msg.bounce && !isDragging && !dropRaf && !isExitingMagic) {
        triggerQBounce();
      }
      updateOcclusionMask();
      updateTopSlotHorizontalClamp();
      scheduleGazeFrame();
      break;
    }

    case 'occlusionRect': {
      setOcclusionTarget(msg.rect || null);
      break;
    }

    case 'windowDetached': {
      if (msg.workArea) workArea = msg.workArea;
      if (msg.monitorBounds) monitorBounds = msg.monitorBounds;
      handleWindowDetached(msg.reason, msg.dropTarget);
      break;
    }

    case 'perchWindowResult': {
      if (msg.workArea) workArea = msg.workArea;
      if (msg.found && msg.window) {
        const w = msg.window;
        const perchX = Math.round(w.segLeft + (w.segRight - w.segLeft) * 0.65);
        ensureStandingThen(() => {
          movePetWorld(perchX, w.top);
          setAnchoredWindow({
            hwnd: w.hwnd,
            isAgyInput: !!w.isAgyInput,
            winLeft: w.winLeft,
            winRight: w.winRight,
            segLeft: w.segLeft,
            segRight: w.segRight,
            winTop: w.top
          });
          goSitLedge(false);
        });
      } else {
        topSlot.say('当前没有露面的普通窗口，先坐任务栏顶沿陪你啦~', 2.4);
        goSitLedge(true, true);
      }
      break;
    }

    case 'perchAgyInputResult': {
      if (msg.workArea) workArea = msg.workArea;
      if (msg.found && msg.window) {
        const w = msg.window;
        const perchX = Math.round(w.segLeft + (w.segRight - w.segLeft) * 0.72);
        ensureStandingThen(() => {
          movePetWorld(perchX, w.top);
          setAnchoredWindow({
            hwnd: w.hwnd,
            isAgyInput: true,
            winLeft: w.winLeft,
            winRight: w.winRight,
            segLeft: w.segLeft,
            segRight: w.segRight,
            winTop: w.top
          });
          goSitLedge(false);
        });
      } else {
        topSlot.say(
          msg.hasAgyWindow
            ? '暂未找到 Antigravity 输入框（切到带输入框的对话页再试试~）'
            : '桌面目前没有露面的 Antigravity 窗口哦~',
          2.6
        );
      }
      break;
    }

    case 'dragMove': {
      if (!isDragging && msg.dragSeq !== dragSeq) return;
      isDragging = true;
      lastDragMoveAtMs = performance.now();
      petPhysX = msg.petPhysX;
      petPhysY = msg.petPhysY;
      updateOcclusionMask();
      updateTopSlotHorizontalClamp();
      dragMouseVx = dragMouseVx * 0.55 + (msg.vxCss || 0) * 0.45;
      break;
    }

    case 'dragEnd': {
      const inDragClip = player.curKey === 'drag_struggle' || player.curKey === 'drag_to_limp' || player.curKey === 'drag_limp';
      if (!isDragging && !inDragClip && msg.dragSeq !== dragSeq) return;
      isDragging = false;
      pointerDown = false;
      releaseActivePointerCapture();
      petRoot.classList.remove('dragging');
      if (dragLimpTimer) { clearTimeout(dragLimpTimer); dragLimpTimer = null; }
      if (msg.workArea) workArea = msg.workArea;
      if (msg.monitorBounds) monitorBounds = msg.monitorBounds;
      if (msg.dpiScale) dpiScale = msg.dpiScale;
      petPhysX = msg.petPhysX;
      petPhysY = msg.petPhysY;
      const fromLimp = dragPhase === 'limp' || dragPhase === 'to_limp';
      dragPhase = 'none';
      handleDragReleased(msg.vxCss || 0, fromLimp, msg.dropTarget);
      break;
    }

    case 'command': {
      await handleCommand(msg.action, msg.payload);
      break;
    }

    case 'visibilityChanged': {
      hiddenForFullscreen = !!msg.hidden;
      stageEl?.classList.toggle('yield-hidden', hiddenForFullscreen);
      player.setHiddenPaused(hiddenForFullscreen);
      workProps.setVisible(!hiddenForFullscreen && player.curKey === 'sit_work');
      if (hiddenForFullscreen) {
        gaze.hide(true, player.currentVideo);
      } else {
        touchActivity();
        scheduleGazeFrame();
      }
      break;
    }

    case 'dashboardState': {
      topSlot.setDashboardOpen(!!msg.open);
      break;
    }

    case 'telemetrySnapshot': {
      applyTelemetrySnapshot(msg.snapshot, true);
      break;
    }

    case 'telemetryEvent': {
      if (!isExitingMagic) handleTelemetryEvent(msg.ev);
      break;
    }

    case 'goodbyeExit': {
      playGoodbyeMagic(true, msg.reason || 'manual');
      break;
    }
  }
});

function applyTelemetrySnapshot(snap, allowStateSync) {
  if (!snap) return;
  topSlot.setQuota(snap.quota5hPct, snap.quotaWeekPct);
  if (snap.activeToolProp) {
    workProps.setTool(snap.activeToolProp);
  }
  telemetryWorking = !!snap.working;
  if (snap.workStartEpochMs > 0) {
    telemetryWorkStartMs = snap.workStartEpochMs;
  }
  if (allowStateSync && startupFinished && telemetryWorking) {
    topSlot.setWorking(true, telemetryWorkStartMs);
  }
}

function handleTelemetryEvent(ev) {
  if (!ev || !ev.kind) return;
  switch (ev.kind) {
    case 'workStarted': {
      telemetryWorking = true;
      if (ev.workStartEpochMs > 0) telemetryWorkStartMs = ev.workStartEpochMs;
      if (ev.toolProp) workProps.setTool(ev.toolProp);
      if (!startupFinished) return;
      enterTelemetryWork(telemetryWorkStartMs, ev.message || '开工啦！星米坐好陪你干活~');
      break;
    }
    case 'toolChanged': {
      if (ev.toolProp) workProps.setTool(ev.toolProp);
      break;
    }
    case 'workCompleted': {
      telemetryWorking = false;
      telemetryWorkStartMs = 0;
      if (isDragging || dropRaf) {
        resumeIntent = 'idle';
        topSlot.setWorking(false);
        workProps.setVisible(false);
        if (ev.message) topSlot.say(ev.message, 3.0);
        return;
      }
      goDoneCheer(ev.message || '');
      break;
    }
    case 'workWarning': {
      if (isDragging || dropRaf) {
        if (ev.message) topSlot.say(ev.message, 2.8);
        return;
      }
      if (isSeated()) {
        player.showClip('sit_error_dizzy', { loop: false, rate: 1.25, onEnded: () => resumeSitWork(telemetryWorkStartMs) });
        if (ev.message) topSlot.say(ev.message, 3.0);
      } else if (ev.message) {
        topSlot.say(ev.message, 2.8);
      }
      break;
    }
    case 'workError': {
      telemetryWorking = false;
      telemetryWorkStartMs = 0;
      workProps.setVisible(false);
      topSlot.setWorking(false);
      if (isDragging || dropRaf) {
        resumeIntent = 'idle';
        if (ev.message) topSlot.say(ev.message, 3.0);
        return;
      }
      ensureStandingThen(() => {
        player.showClip('error_dizzy', { loop: false, rate: 1.25, onEnded: () => playIdleImmediate(true) });
        topSlot.say(ev.message || '呜哇！任务中断报错啦，主人来看看！', 3.0);
      });
      break;
    }
    case 'approvalChanged': {
      if (ev.awaitingDecision) {
        resumeIntent = 'approval';
        workProps.setVisible(false);
        if (isDragging || dropRaf) return;
        if (posture !== 'approval') {
          ensureStandingThen(() => {
            topSlot.setWorking(false);
            player.showClip('approval_enter', {
              loop: false, rate: config.transitionSpeed || 1.5, onEnded: () => {
                setPosture('approval');
                player.showClip('approval_loop', { loop: true, rate: 1.0 });
                topSlot.say(ev.message || '主人！卡在待审批啦，快来看一眼！', 3.2);
              }
            });
          });
        }
      } else if (posture === 'approval') {
        if (telemetryWorking) {
          enterTelemetryWork(telemetryWorkStartMs, ev.message || '审批通过，继续推进咯~');
        } else {
          if (ev.message) topSlot.say(ev.message, 2.2);
          goIdle();
        }
      }
      break;
    }
    case 'bubble': {
      if (ev.message) topSlot.say(ev.message, 2.4);
      break;
    }
  }
}

async function handleCommand(action, payload) {
  if (isExitingMagic) return;
  touchActivity();
  switch (action) {
    case 'peek': goPeekEntrance(); break;
    case 'goodbye_demo': playGoodbyeMagic(false, 'demo'); break;
    case 'idle': goIdle(); break;
    case 'sit_window':
      postHost({ type: 'requestPerchWindow', intent: 'sit' });
      break;
    case 'sit_agy_input':
      postHost({ type: 'requestPerchAgyInput' });
      break;
    case 'sit_ledge': goSitLedge(true); break;
    case 'sit_chair': goSitChair(); break;
    case 'sleep': goSleep(false); break;
    case 'pat_head': goPatHead(); break;
    case 'poke_shy': goPokeShy(); break;
    case 'approval': goApprovalToggle(); break;
    case 'done_cheer': goDoneCheer(); break;
    case 'error_dizzy': goErrorDizzy(); break;
    case 'patrol_once': {
      ensureStandingThen(() => doOnePatrolStroll(config.patrolEnabled));
      break;
    }
    case 'hero_fall_demo': {
      setAnchoredWindow(null);
      const xPos = Math.min(getSafeRightBoundPhysX(), petPhysX);
      const startY = Math.max(workArea.top + config.petHeightPx * dpiScale, workArea.bottom - 340 * dpiScale);
      movePetWorld(xPos, startY);
      startFreeFall(xPos, workArea.bottom, { forceHero: true });
      break;
    }
    case 'switch_skin': {
      const nextSkin = payload?.skinId;
      if (!nextSkin || nextSkin === config.skinId) return;
      gaze.hide(true, player.currentVideo);
      player.curKey = '';
      config.skinId = nextSkin;
      await skinLoader.loadSkin(nextSkin);
      applySkinLayoutAndReport();
      if (telemetryWorking) enterTelemetryWork(telemetryWorkStartMs, '');
      else playIdleImmediate(true);
      topSlot.say(`已切换皮肤：${skinLoader.manifest?.display_name_private || nextSkin}`, 2.4);
      break;
    }
  }
}

postHost({ type: 'ready' });
