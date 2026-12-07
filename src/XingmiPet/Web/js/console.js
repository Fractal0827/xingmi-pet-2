const host = window.chrome?.webview;
function postHost(obj) {
  try { host?.postMessage(obj); } catch {}
}

let binding = false;

const els = {
  tabBtns: [...document.querySelectorAll('.tab-btn')],
  paneSwitches: document.getElementById('paneSwitches'),
  paneTuning: document.getElementById('paneTuning'),
  paneTests: document.getElementById('paneTests'),

  teleDot: document.getElementById('teleDot'),
  teleText: document.getElementById('teleText'),
  btnOpenDash: document.getElementById('btnOpenDash'),
  btnInstallBridge: document.getElementById('btnInstallBridge'),

  rngPetH: document.getElementById('rngPetH'),
  valPetH: document.getElementById('valPetH'),
  chkGaze: document.getElementById('chkGaze'),
  rngGazeR: document.getElementById('rngGazeR'),
  valGazeR: document.getElementById('valGazeR'),
  chkPatrol: document.getElementById('chkPatrol'),
  rngPatrolW: document.getElementById('rngPatrolW'),
  valPatrolW: document.getElementById('valPatrolW'),
  selSkin: document.getElementById('selSkin'),

  selDropMode: document.getElementById('selDropMode'),
  selAutoSleep: document.getElementById('selAutoSleep'),
  selMiniBar: document.getElementById('selMiniBar'),
  selSpeed: document.getElementById('selSpeed'),
  chkTopmost: document.getElementById('chkTopmost'),
  chkPeek: document.getElementById('chkPeek'),
  chkFullscreenHide: document.getElementById('chkFullscreenHide'),
  chkExitWithAgy: document.getElementById('chkExitWithAgy'),
  chkAgyInputPerch: document.getElementById('chkAgyInputPerch'),

  chkSoundMute: document.getElementById('chkSoundMute'),
  selSoundStyle: document.getElementById('selSoundStyle'),
  rngVol: document.getElementById('rngVol'),
  valVol: document.getElementById('valVol'),

  btnRefreshTele: document.getElementById('btnRefreshTele'),
  btnOpenDataDir: document.getElementById('btnOpenDataDir'),
  btnOpenDevTools: document.getElementById('btnOpenDevTools'),
  btnHide: document.getElementById('btnHide'),
};

// Tab switching (3 tabs: switches / tuning / tests)
function setTab(tabName) {
  els.tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
  els.paneSwitches.classList.toggle('active', tabName === 'switches');
  els.paneTuning.classList.toggle('active', tabName === 'tuning');
  els.paneTests.classList.toggle('active', tabName === 'tests');
  postHost({ type: 'hidePreview' });
}

els.tabBtns.forEach((btn) => {
  btn.addEventListener('click', () => setTab(btn.dataset.tab));
});

// Top banner actions
els.btnOpenDash.addEventListener('click', () => postHost({ type: 'openDashboard' }));
els.btnInstallBridge.addEventListener('click', () => postHost({ type: 'installBridge' }));
els.btnHide.addEventListener('click', () => postHost({ type: 'hideWindow' }));

// Sliders with live desktop overlay previews
els.rngPetH.addEventListener('input', () => {
  if (binding) return;
  const v = Number(els.rngPetH.value);
  els.valPetH.textContent = `${v} px`;
  postHost({ type: 'patchConfig', patch: { petHeightPx: v } });
});

els.rngGazeR.addEventListener('input', () => {
  if (binding) return;
  const v = Number(els.rngGazeR.value);
  els.valGazeR.textContent = `${v} px`;
  postHost({ type: 'patchConfig', patch: { gazeRadiusPx: v }, preview: 'gaze' });
});
els.rngGazeR.addEventListener('change', () => postHost({ type: 'hidePreview' }));
els.rngGazeR.addEventListener('pointerup', () => postHost({ type: 'hidePreview' }));

els.rngPatrolW.addEventListener('input', () => {
  if (binding) return;
  const v = Number(els.rngPatrolW.value);
  els.valPatrolW.textContent = `${v} px`;
  postHost({ type: 'patchConfig', patch: { patrolLeftLimitPx: v }, preview: 'patrol' });
});
els.rngPatrolW.addEventListener('change', () => postHost({ type: 'hidePreview' }));
els.rngPatrolW.addEventListener('pointerup', () => postHost({ type: 'hidePreview' }));

// Checkboxes
els.chkGaze.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { gazeEnabled: els.chkGaze.checked } });
});
els.chkPatrol.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { patrolEnabled: els.chkPatrol.checked } });
});
els.chkTopmost.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { topmost: els.chkTopmost.checked } });
});
els.chkPeek.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { peekOnStartup: els.chkPeek.checked } });
});
els.chkFullscreenHide.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { fullscreenHideEnabled: els.chkFullscreenHide.checked } });
});
els.chkExitWithAgy.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { exitWithAgy: els.chkExitWithAgy.checked } });
});
els.chkAgyInputPerch.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { agyInputPerchEnabled: els.chkAgyInputPerch.checked } });
});

// Selects
els.selDropMode.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { dropMode: els.selDropMode.value } });
});
els.selAutoSleep.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { autoSleepMinutes: Number(els.selAutoSleep.value) } });
});
els.selMiniBar.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { miniBarMode: els.selMiniBar.value } });
});
els.selSpeed.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { transitionSpeed: Number(els.selSpeed.value) } });
});
els.selSkin.addEventListener('change', () => {
  if (!binding) postHost({ type: 'switchSkin', skinId: els.selSkin.value });
});

// Sound controls
els.chkSoundMute.addEventListener('change', () => {
  if (!binding) postHost({ type: 'patchConfig', patch: { soundMuted: els.chkSoundMute.checked } });
});
els.selSoundStyle.addEventListener('change', () => {
  if (!binding) postHost({ type: 'setSoundStyle', style: els.selSoundStyle.value });
});
els.rngVol.addEventListener('input', () => {
  if (binding) return;
  const pct = Number(els.rngVol.value);
  els.valVol.textContent = `${pct}%`;
  postHost({ type: 'setSoundVolume', volume: pct / 100, audition: false });
});
els.rngVol.addEventListener('change', () => {
  if (binding) return;
  const pct = Number(els.rngVol.value);
  postHost({ type: 'setSoundVolume', volume: pct / 100, audition: true });
});

document.querySelectorAll('.sound-slot').forEach((slot) => {
  const kind = slot.dataset.kind;
  slot.querySelector('.slot-play').addEventListener('click', () => {
    postHost({ type: 'playSound', kind });
  });
  slot.querySelector('.slot-custom').addEventListener('click', () => {
    postHost({ type: 'customSound', kind });
  });
});

// Tab 2 Action Testbed buttons
document.querySelectorAll('.act-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    postHost({ type: 'petCommand', action: btn.dataset.cmd });
  });
});

els.btnRefreshTele.addEventListener('click', () => postHost({ type: 'refreshTelemetry' }));
els.btnOpenDataDir.addEventListener('click', () => postHost({ type: 'openDataDir' }));
els.btnOpenDevTools.addEventListener('click', () => postHost({ type: 'openDevTools' }));

// State binding from C# host
function applyState(payload) {
  binding = true;
  try {
    const c = payload.config;
    if (c) {
      els.rngPetH.value = c.petHeightPx;
      els.valPetH.textContent = `${c.petHeightPx} px`;

      els.chkGaze.checked = !!c.gazeEnabled;
      els.rngGazeR.value = c.gazeRadiusPx;
      els.valGazeR.textContent = `${c.gazeRadiusPx} px`;

      els.chkPatrol.checked = !!c.patrolEnabled;
      els.rngPatrolW.value = c.patrolLeftLimitPx;
      els.valPatrolW.textContent = `${c.patrolLeftLimitPx} px`;

      els.selDropMode.value = c.dropMode || 'free';
      els.selAutoSleep.value = String(c.autoSleepMinutes ?? 5);
      els.selMiniBar.value = c.miniBarMode || 'ring';
      els.selSpeed.value = String(c.transitionSpeed ?? 1.5);
      els.chkTopmost.checked = !!c.topmost;
      els.chkPeek.checked = !!c.peekOnStartup;
      els.chkFullscreenHide.checked = !!c.fullscreenHideEnabled;
      els.chkExitWithAgy.checked = !!c.exitWithAgy;
      els.chkAgyInputPerch.checked = c.agyInputPerchEnabled !== false;

      els.chkSoundMute.checked = !!c.soundMuted;
      els.selSoundStyle.value = c.soundStyle || 'real_cat';
      const volPct = Math.max(1, Math.min(100, Math.round((c.soundVolume ?? 0.35) * 100)));
      els.rngVol.value = volPct;
      els.valVol.textContent = `${volPct}%`;
    }

    if (Array.isArray(payload.skins)) {
      const sig = payload.skins.map((s) => `${s.id}|${s.displayNamePublic || s.displayNamePrivate}|${s.assetCount}`).join('\n');
      if (els.selSkin.dataset.sig !== sig) {
        els.selSkin.dataset.sig = sig;
        els.selSkin.innerHTML = '';
        for (const s of payload.skins) {
          const opt = document.createElement('option');
          opt.value = s.id;
          opt.textContent = `${s.displayNamePublic || s.displayNamePrivate} (${s.assetCount}资产)`;
          els.selSkin.appendChild(opt);
        }
      }
      if (c?.skinId) els.selSkin.value = c.skinId;
    }

    if (payload.customSounds) {
      document.querySelectorAll('.sound-slot').forEach((slot) => {
        const kind = slot.dataset.kind;
        const btn = slot.querySelector('.slot-custom');
        const has = !!payload.customSounds[kind];
        btn.classList.toggle('has-custom', has);
        btn.textContent = has ? '✓ 自定义 (点还原)' : '导入 WAV';
      });
    }

    if (payload.telemetry) {
      applyTelemetry(payload.telemetry);
    }
  } finally {
    binding = false;
  }
}

function applyTelemetry(snap) {
  if (!snap) return;
  if (snap.connectionStatus === 'connected') {
    els.teleDot.className = 'dot ' + (snap.working ? 'running' : 'connected');
    const mode = snap.working ? `工作中 (${Math.max(1, snap.runningCount || 1)}会话)` : '空闲待机';
    const q5 = typeof snap.quota5hPct === 'number' ? ` · 5h ${snap.quota5hPct.toFixed(0)}%` : '';
    const qW = typeof snap.quotaWeekPct === 'number' ? ` · 周 ${snap.quotaWeekPct.toFixed(0)}%` : '';
    els.teleText.textContent = `Antigravity RPC 已连线 · ${mode}${q5}${qW}`;
  } else if (snap.connectionStatus === 'offline') {
    els.teleDot.className = 'dot offline';
    els.teleText.textContent = 'Antigravity 当前离线（历史热力图仍可正常查看）';
  } else {
    els.teleDot.className = 'dot waiting';
    els.teleText.textContent = '等待桥接启动（点右侧“更新桥接”并重启 Antigravity 激活）';
  }
}

host?.addEventListener('message', (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;
  if (msg.type === 'state') applyState(msg);
  else if (msg.type === 'telemetry') applyTelemetry(msg.telemetry);
});

postHost({ type: 'ready' });
