import os
import sys
import json
import subprocess
import numpy as np
import cv2
from PIL import Image, ImageDraw, ImageFont
import imageio_ffmpeg


def key_frame_rgba(bgr: np.ndarray, lo: float = 28.0, hi: float = 82.0) -> np.ndarray:
    """High-precision green-screen chroma key + edge despill returning uint8 RGBA."""
    rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB).astype(np.float32)
    r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    max_rb = np.maximum(r, b)
    green_excess = g - max_rb

    # Soft alpha ramp in transition band
    alpha = np.clip((hi - green_excess) / (hi - lo), 0.0, 1.0)

    # Remove tiny isolated compression specks in the background
    fg_bin = (alpha > 0.15).astype(np.uint8)
    num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(fg_bin, connectivity=8)
    if num_labels > 1:
        keep = np.zeros(num_labels, dtype=bool)
        for lbl in range(1, num_labels):
            if stats[lbl, cv2.CC_STAT_AREA] >= 50:
                keep[lbl] = True
        mask_keep = keep[labels]
        alpha = np.where(mask_keep, alpha, 0.0)

    # Despill green channel along edges and any greenish spill pixels
    g_despill = np.minimum(g, max_rb + 6.0)
    spill_mask = (green_excess > 14.0) | (alpha < 0.98)
    rgb_out = rgb.copy()
    rgb_out[:, :, 1] = np.where(spill_mask, g_despill, g)

    # Premultiply-clean RGB where alpha == 0 so VP9 doesn't bleed green from transparent pixels
    zero_a = alpha < 0.01
    rgb_out[zero_a] = 0.0

    rgba = np.dstack([
        np.clip(rgb_out, 0, 255).astype(np.uint8),
        np.clip(alpha * 255.0, 0, 255).astype(np.uint8),
    ])
    return rgba


def encode_vp9_alpha(frames_rgba, fps: float, out_path: str, target_h: int = None, crf: int = 24):
    ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
    h0, w0 = frames_rgba[0].shape[:2]
    if target_h is not None and target_h < h0:
        scale = target_h / h0
        w = int(round(w0 * scale))
        h = target_h
        # VP9 likes even dimensions
        w = w + (w % 2)
        h = h + (h % 2)
    else:
        w = w0 - (w0 % 2)
        h = h0 - (h0 % 2)

    cmd = [
        ffmpeg, '-y',
        '-f', 'rawvideo',
        '-vcodec', 'rawvideo',
        '-pix_fmt', 'rgba',
        '-s', f'{w}x{h}',
        '-r', f'{fps:.4f}',
        '-i', '-',
        '-an',
        '-c:v', 'libvpx-vp9',
        '-pix_fmt', 'yuva420p',
        '-auto-alt-ref', '0',
        '-g', '24',
        '-crf', str(crf),
        '-b:v', '0',
        '-row-mt', '1',
        '-deadline', 'good',
        '-cpu-used', '2',
        out_path,
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    for fr in frames_rgba:
        if fr.shape[1] != w or fr.shape[0] != h:
            fr_out = cv2.resize(fr, (w, h), interpolation=cv2.INTER_AREA if h < h0 else cv2.INTER_LANCZOS4)
        else:
            fr_out = fr
        proc.stdin.write(fr_out.tobytes())
    proc.stdin.close()
    _, err = proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f'ffmpeg failed ({proc.returncode}): {err.decode("utf-8", "ignore")[-800:]}')
    return w, h, os.path.getsize(out_path)


def process_video(in_mp4: str, out_dir: str, name: str, preview_dir: str = None):
    os.makedirs(out_dir, exist_ok=True)
    cap = cv2.VideoCapture(in_mp4)
    if not cap.isOpened():
        raise RuntimeError(f'Cannot open video: {in_mp4}')

    fps = cap.get(cv2.CAP_PROP_FPS) or 24.0
    frames_rgba = []
    foot_ys = []
    bboxes = []

    while True:
        ret, bgr = cap.read()
        if not ret:
            break
        rgba = key_frame_rgba(bgr)
        ys, xs = np.where(rgba[:, :, 3] > 20)
        if len(ys) > 0:
            bbox = (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)
            bboxes.append(bbox)
            foot_ys.append(int(ys.max()))
        frames_rgba.append(rgba)
    cap.release()

    if not frames_rgba or not bboxes:
        raise RuntimeError('No foreground frames extracted.')

    h_src, w_src = frames_rgba[0].shape[:2]
    pad = 16
    x0 = max(0, min(b[0] for b in bboxes) - pad)
    y0 = max(0, min(b[1] for b in bboxes) - pad)
    x1 = min(w_src, max(b[2] for b in bboxes) + pad)
    y1 = min(h_src, max(b[3] for b in bboxes) + pad)

    # Make even width/height
    if (x1 - x0) % 2 == 1:
        x1 = min(w_src, x1 + 1) if x1 < w_src else x1 - 1
    if (y1 - y0) % 2 == 1:
        y1 = min(h_src, y1 + 1) if y1 < h_src else y1 - 1

    cropped = [fr[y0:y1, x0:x1] for fr in frames_rgba]

    # Drop identical/nearly-identical final frame if seamless loop has duplicate endpoint? Keep all for QA first, measure seam diff!
    seam_mae = float(np.mean(np.abs(cropped[0].astype(np.float32) - cropped[-1].astype(np.float32))))
    foot_drift = int(max(foot_ys) - min(foot_ys)) if foot_ys else 0

    full_webm = os.path.join(out_dir, f'{name}_full.webm')
    pet_webm = os.path.join(out_dir, f'{name}_360h.webm')
    fw, fh, fsize = encode_vp9_alpha(cropped, fps, full_webm, target_h=None, crf=22)
    pw, ph, psize = encode_vp9_alpha(cropped, fps, pet_webm, target_h=360, crf=24)

    # Build 8-frame QA contact sheet on Dark + Light desktops
    idxs = np.linspace(0, len(cropped) - 1, 8).astype(int)
    cell_h = 260
    scale = cell_h / cropped[0].shape[0]
    cell_w = max(160, int(round(cropped[0].shape[1] * scale)) + 24)
    W = cell_w * 4 + 40
    H = (cell_h + 64) * 2 + 40
    qa = Image.new('RGBA', (W, H), (28, 30, 40, 255))
    draw = ImageDraw.Draw(qa)
    draw.rectangle([0, H // 2, W, H], fill=(242, 244, 248, 255))

    try:
        font = ImageFont.truetype(os.path.join(os.environ.get('WINDIR', ''), 'Fonts', 'msyh.ttc'), 15)
    except Exception:
        font = ImageFont.load_default()

    draw.text((20, 10), f'{name} 抽帧质检（深色桌面：t=0.0s ~ 中段） | {len(cropped)}帧 @ {fps:.1f}fps | 首尾帧MAE={seam_mae:.2f} | 脚底抖动={foot_drift}px', fill=(220, 228, 245, 255), font=font)
    draw.text((20, H // 2 + 10), f'{name} 抽帧质检（浅色桌面：后半段 ~ 尾帧） | 全尺寸 {fw}x{fh} ({fsize/1024:.0f}KB) | 桌宠版 {pw}x{ph} ({psize/1024:.0f}KB)', fill=(40, 46, 62, 255), font=font)

    for slot, fi in enumerate(idxs):
        row = 0 if slot < 4 else 1
        col = slot % 4
        img_rgba = Image.fromarray(cropped[fi], 'RGBA')
        rw = int(round(img_rgba.width * scale))
        r_img = img_rgba.resize((rw, cell_h), Image.Resampling.LANCZOS)
        cx = 20 + col * cell_w + cell_w // 2
        by = (42 + cell_h) if row == 0 else (H // 2 + 42 + cell_h)
        # Draw subtle window ledge
        ledge_c = (48, 52, 68, 255) if row == 0 else (216, 222, 232, 255)
        draw.rectangle([cx - cell_w // 2 + 8, by, cx + cell_w // 2 - 8, by + 12], fill=ledge_c)
        qa.alpha_composite(r_img, (cx - rw // 2, by - cell_h))
        t_sec = fi / fps
        tc = (190, 200, 220, 255) if row == 0 else (60, 68, 86, 255)
        draw.text((cx - 38, by + 14), f'#{fi} ({t_sec:.2f}s)', fill=tc, font=font)

    qa_path = os.path.join(out_dir, f'{name}_qa_sheet.png')
    qa.convert('RGB').save(qa_path)
    if preview_dir:
        os.makedirs(preview_dir, exist_ok=True)
        qa.convert('RGB').save(os.path.join(preview_dir, f'{name}_qa_sheet.png'))

    # Generate standalone interactive HTML previewer (open in Chrome/Edge to watch live transparent WebM!)
    html = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>{name} 透明 WebM 实机预览</title>
<style>
  body {{ margin:0; font-family: "Microsoft YaHei", sans-serif; display:flex; flex-direction:column; align-items:center; justify-content:center; min-height:100vh; background:#1c1e28; color:#e6ecf8; transition: background .25s, color .25s; }}
  body.light {{ background:#f2f4f8; color:#222836; }}
  body.grid {{ background: repeating-conic-gradient(#cfd5e2 0% 25%, #ffffff 0% 50%) 50% / 24px 24px; color:#222836; }}
  .bar {{ position:fixed; top:16px; display:flex; gap:10px; background:rgba(20,22,30,.78); padding:10px 16px; border-radius:999px; backdrop-filter:blur(8px); color:#fff; font-size:14px; }}
  button {{ border:0; border-radius:999px; padding:6px 14px; cursor:pointer; background:#3a4056; color:#fff; font-size:13px; }}
  button:hover {{ background:#556084; }}
  .stage {{ display:flex; gap:48px; align-items:flex-end; padding-bottom:14px; border-bottom:10px solid rgba(110,120,150,.35); }}
  .box {{ text-align:center; }}
  video {{ display:block; pointer-events:none; }}
  .cap {{ margin-top:8px; font-size:13px; opacity:.8; }}
</style>
</head>
<body>
  <div class="bar">
    <span>星米 2.0 透明 WebM 预览：{name}</span>
    <button onclick="document.body.className=''">深色桌面</button>
    <button onclick="document.body.className='light'">浅色桌面</button>
    <button onclick="document.body.className='grid'">透明棋盘格</button>
    <button onclick="document.querySelectorAll('video').forEach(v=>v.style.transform=v.style.transform?'':'scaleX(-1)')">水平镜像</button>
  </div>
  <div class="stage">
    <div class="box">
      <video src="{name}_full.webm" autoplay loop muted playsinline style="height:420px"></video>
      <div class="cap">高清原尺寸 ({fw}×{fh}, {fsize/1024:.0f} KB)</div>
    </div>
    <div class="box">
      <video src="{name}_360h.webm" autoplay loop muted playsinline style="height:200px"></video>
      <div class="cap">真实桌宠 200px ({pw}×{ph}, {psize/1024:.0f} KB)</div>
    </div>
    <div class="box">
      <video src="{name}_360h.webm" autoplay loop muted playsinline style="height:140px"></video>
      <div class="cap">紧凑小窗 140px</div>
    </div>
  </div>
</body>
</html>"""
    html_path = os.path.join(out_dir, f'{name}_preview.html')
    open(html_path, 'w', encoding='utf-8').write(html)

    report = {
        'input': in_mp4,
        'frames': len(cropped),
        'fps': round(fps, 2),
        'duration_s': round(len(cropped) / fps, 2),
        'crop_rect': [x0, y0, x1, y1],
        'full_webm': {'path': full_webm, 'size': [fw, fh], 'kb': round(fsize / 1024, 1)},
        'pet_webm': {'path': pet_webm, 'size': [pw, ph], 'kb': round(psize / 1024, 1)},
        'loop_seam_mae': round(seam_mae, 2),
        'foot_drift_px': foot_drift,
        'qa_sheet': qa_path,
        'html_preview': html_path,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    in_mp4 = sys.argv[1]
    out_dir = sys.argv[2]
    name = sys.argv[3]
    preview_dir = sys.argv[4] if len(sys.argv) > 4 else None
    process_video(in_mp4, out_dir, name, preview_dir)
