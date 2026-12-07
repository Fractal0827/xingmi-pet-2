using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;

namespace XingmiPet.Shell;

/// <summary>
/// 透明点击穿透的桌面实时可视预览层：
/// 用于拖动设置滑块时在桌面上实时画出 96 向追踪感应圆环 / 巡逻防遮挡左右边界线。
/// </summary>
public sealed class OverlayPreviewForm : Form
{
    private readonly System.Windows.Forms.Timer _autoHideTimer;

    public OverlayPreviewForm()
    {
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        Bounds = new Rectangle(-10000, -10000, 10, 10);

        _autoHideTimer = new System.Windows.Forms.Timer { Interval = 1100 };
        _autoHideTimer.Tick += (_, _) => HideOverlay();
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= NativeMethods.WS_EX_LAYERED
                        | NativeMethods.WS_EX_TRANSPARENT
                        | NativeMethods.WS_EX_TOOLWINDOW
                        | NativeMethods.WS_EX_NOACTIVATE
                        | NativeMethods.WS_EX_TOPMOST;
            return cp;
        }
    }

    public void ShowGazeRadius(int centerPhysX, int centerPhysY, int outerCssRadius, int blindCssRadius, double dpiScale)
    {
        var outerR = Math.Max(30, (int)Math.Round(outerCssRadius * dpiScale));
        var innerR = Math.Max(10, (int)Math.Round(blindCssRadius * dpiScale));
        var pad = (int)Math.Round(36 * dpiScale);
        var size = (outerR + pad) * 2;
        if (size > 3800) size = 3800;

        using var bmp = new Bitmap(size, size, PixelFormat.Format32bppPArgb);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);

            var cx = size / 2f;
            var cy = size / 2f;

            // Soft translucent fill inside sensing radius
            using (var fill = new SolidBrush(Color.FromArgb(26, 124, 154, 255)))
                g.FillEllipse(fill, cx - outerR, cy - outerR, outerR * 2, outerR * 2);

            // Outer dashed sensing ring
            using (var pen = new Pen(Color.FromArgb(215, 142, 180, 255), (float)(2.2 * dpiScale)))
            {
                pen.DashPattern = new[] { 6f, 4f };
                g.DrawEllipse(pen, cx - outerR, cy - outerR, outerR * 2, outerR * 2);
            }

            // Inner blind-zone / interaction core ring
            using (var innerPen = new Pen(Color.FromArgb(165, 192, 132, 252), (float)(1.6 * dpiScale)))
            {
                innerPen.DashStyle = DashStyle.Dot;
                g.DrawEllipse(innerPen, cx - innerR, cy - innerR, innerR * 2, innerR * 2);
            }

            // Pill label
            var label = $"96向视线半径 {outerCssRadius} px";
            using var font = new Font("Microsoft YaHei UI", (float)(10.5 * dpiScale), FontStyle.Bold, GraphicsUnit.Pixel);
            var textSize = g.MeasureString(label, font);
            var lx = cx - textSize.Width / 2f;
            var ly = (centerPhysY - outerR < (int)(44 * dpiScale))
                ? cy + outerR - textSize.Height - (float)(10 * dpiScale)
                : cy - outerR + (float)(10 * dpiScale);

            var pill = new RectangleF(lx - 10 * (float)dpiScale, ly - 4 * (float)dpiScale,
                textSize.Width + 20 * (float)dpiScale, textSize.Height + 8 * (float)dpiScale);
            using (var bg = new SolidBrush(Color.FromArgb(210, 22, 26, 42)))
            using (var border = new Pen(Color.FromArgb(180, 145, 168, 255), 1f))
            {
                using var path = RoundedRect(pill, 9f * (float)dpiScale);
                g.FillPath(bg, path);
                g.DrawPath(border, path);
            }
            using var txtBrush = new SolidBrush(Color.FromArgb(240, 232, 240, 255));
            g.DrawString(label, font, txtBrush, lx, ly);
        }

        PresentBitmap(bmp, centerPhysX - size / 2, centerPhysY - size / 2);
        ResetAutoHide();
    }

    public void ShowPatrolBounds(Rectangle workArea, int leftPhysX, int rightPhysX, int floorPhysY, int widthCss, double dpiScale)
    {
        var pad = (int)Math.Round(48 * dpiScale);
        var x0 = Math.Max(workArea.Left, leftPhysX - pad);
        var x1 = Math.Min(workArea.Right, rightPhysX + pad);
        var w = Math.Max(80, x1 - x0);
        var h = Math.Max(140, (int)Math.Round(240 * dpiScale));
        var y0 = Math.Max(workArea.Top, floorPhysY - h + (int)Math.Round(18 * dpiScale));

        using var bmp = new Bitmap(w, h, PixelFormat.Format32bppPArgb);
        using (var g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.Clear(Color.Transparent);

            var relLeft = Math.Clamp(leftPhysX - x0, 2, w - 3);
            var relRight = Math.Clamp(rightPhysX - x0, 2, w - 3);
            var relFloor = Math.Clamp(floorPhysY - y0, 10, h - 6);

            // Translucent patrol strip
            using (var strip = new SolidBrush(Color.FromArgb(30, 130, 175, 255)))
                g.FillRectangle(strip, relLeft, 24, Math.Max(1, relRight - relLeft), Math.Max(1, relFloor - 24));

            // Left & right vertical boundary lines
            using (var linePen = new Pen(Color.FromArgb(225, 164, 135, 255), (float)(2.4 * dpiScale)))
            {
                linePen.DashPattern = new[] { 6f, 4f };
                g.DrawLine(linePen, relLeft, 18, relLeft, relFloor);
                g.DrawLine(linePen, relRight, 18, relRight, relFloor);
            }

            // Floor baseline
            using (var basePen = new Pen(Color.FromArgb(200, 118, 196, 255), (float)(2.0 * dpiScale)))
                g.DrawLine(basePen, relLeft, relFloor, relRight, relFloor);

            var label = $"空闲巡逻范围：距右侧 {widthCss} px";
            using var font = new Font("Microsoft YaHei UI", (float)(10.5 * dpiScale), FontStyle.Bold, GraphicsUnit.Pixel);
            var textSize = g.MeasureString(label, font);
            var lx = Math.Clamp((relLeft + relRight) / 2f - textSize.Width / 2f, 12, Math.Max(12, w - textSize.Width - 12));
            var ly = 6f * (float)dpiScale;
            var pill = new RectangleF(lx - 10 * (float)dpiScale, ly - 3 * (float)dpiScale,
                textSize.Width + 20 * (float)dpiScale, textSize.Height + 6 * (float)dpiScale);
            using (var bg = new SolidBrush(Color.FromArgb(215, 22, 26, 42)))
            using (var border = new Pen(Color.FromArgb(185, 164, 135, 255), 1f))
            {
                using var path = RoundedRect(pill, 8f * (float)dpiScale);
                g.FillPath(bg, path);
                g.DrawPath(border, path);
            }
            using var txtBrush = new SolidBrush(Color.FromArgb(245, 232, 240, 255));
            g.DrawString(label, font, txtBrush, lx, ly);
        }

        PresentBitmap(bmp, x0, y0);
        ResetAutoHide();
    }

    public void HideOverlay()
    {
        _autoHideTimer.Stop();
        if (Visible) Hide();
    }

    private void ResetAutoHide()
    {
        _autoHideTimer.Stop();
        _autoHideTimer.Start();
    }

    private void PresentBitmap(Bitmap bmp, int screenX, int screenY)
    {
        if (!IsHandleCreated) CreateHandle();
        if (!Visible) Show();

        var screenDc = NativeMethods.GetDC(IntPtr.Zero);
        var memDc = NativeMethods.CreateCompatibleDC(screenDc);
        var hBitmap = IntPtr.Zero;
        var oldBitmap = IntPtr.Zero;
        try
        {
            hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
            oldBitmap = NativeMethods.SelectObject(memDc, hBitmap);
            var size = new NativeMethods.SIZE { cx = bmp.Width, cy = bmp.Height };
            var srcPt = new NativeMethods.POINT { X = 0, Y = 0 };
            var dstPt = new NativeMethods.POINT { X = screenX, Y = screenY };
            var blend = new NativeMethods.BLENDFUNCTION
            {
                BlendOp = NativeMethods.AC_SRC_OVER,
                BlendFlags = 0,
                SourceConstantAlpha = 255,
                AlphaFormat = NativeMethods.AC_SRC_ALPHA
            };
            NativeMethods.UpdateLayeredWindow(Handle, screenDc, ref dstPt, ref size, memDc, ref srcPt, 0, ref blend, NativeMethods.ULW_ALPHA);
            NativeMethods.SetTopmostNoActivate(Handle);
        }
        finally
        {
            if (oldBitmap != IntPtr.Zero) NativeMethods.SelectObject(memDc, oldBitmap);
            if (hBitmap != IntPtr.Zero) NativeMethods.DeleteObject(hBitmap);
            NativeMethods.DeleteDC(memDc);
            NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    private static GraphicsPath RoundedRect(RectangleF r, float radius)
    {
        var path = new GraphicsPath();
        var d = Math.Min(radius * 2, Math.Min(r.Width, r.Height));
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }
}
